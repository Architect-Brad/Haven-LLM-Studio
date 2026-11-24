#include "model_manager.h"
#include <filesystem>
#include <algorithm>
#include <chrono>
#include <fstream>
#include <sstream>

namespace haven {

namespace fs = std::filesystem;

#ifdef HAVEN_USE_LIBCURL
#include <curl/curl.h>

namespace {

struct DownloadContext {
    std::ofstream* out;
    DownloadProgressCallback progress;
    std::chrono::steady_clock::time_point last_update;
};

size_t writeCallback(void* ptr, size_t size, size_t nmemb, void* userdata) {
    auto* ctx = static_cast<DownloadContext*>(userdata);
    ctx->out->write(static_cast<const char*>(ptr), static_cast<std::streamsize>(size * nmemb));
    if (!ctx->out->good()) {
        return 0;
    }
    return size * nmemb;
}

int progressCallback(void* userdata, curl_off_t dltotal, curl_off_t dlnow,
                     curl_off_t /*ultotal*/, curl_off_t /*ulnow*/) {
    auto* ctx = static_cast<DownloadContext*>(userdata);
    if (!ctx->progress || dltotal <= 0) {
        return 0;
    }

    const auto now = std::chrono::steady_clock::now();
    const double dt = std::chrono::duration<double>(now - ctx->last_update).count();
    if (dt < 0.25) {
        return 0;  // Throttle progress callbacks to ~4 Hz
    }
    ctx->last_update = now;

    const double progress = (static_cast<double>(dlnow) / static_cast<double>(dltotal)) * 100.0;
    const double speed_mbps = dt > 0 ? (static_cast<double>(dlnow) / (1000.0 * 1000.0) / dt) : 0.0;
    ctx->progress(progress, speed_mbps);
    return 0;  // Continue
}

} // namespace
#endif // HAVEN_USE_LIBCURL

ModelManager::ModelManager(const std::string& models_directory)
    : models_dir_(models_directory) {
    scanForModels();
}

ModelManager::~ModelManager() = default;

std::vector<ModelInfo> ModelManager::listModels() const {
    return cached_models_;
}

std::optional<ModelInfo> ModelManager::getModelInfo(const std::string& model_path) const {
    for (const auto& model : cached_models_) {
        if (model.path == model_path) {
            return model;
        }
    }
    return std::nullopt;
}

bool ModelManager::downloadFromHuggingFace(
    const std::string& repo_id,
    const std::string& filename,
    DownloadProgressCallback callback
) {
#ifndef HAVEN_USE_LIBCURL
    (void)repo_id;
    (void)filename;
    (void)callback;
    last_error_ = "HuggingFace download requires libcurl (build with HAVEN_USE_LIBCURL=ON)";
    return false;
#else
    const std::string url = "https://huggingface.co/" + repo_id + "/resolve/main/" + filename;

    fs::create_directories(models_dir_);
    const fs::path dest = fs::path(models_dir_) / filename;
    std::ofstream out(dest, std::ios::binary);
    if (!out.is_open()) {
        last_error_ = "Failed to open output file: " + dest.string();
        return false;
    }

    DownloadContext ctx{&out, callback, std::chrono::steady_clock::now()};

    CURL* curl = curl_easy_init();
    if (!curl) {
        last_error_ = "Failed to initialize libcurl";
        return false;
    }

    curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 5L);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, writeCallback);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &ctx);
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, progressCallback);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &ctx);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "haven-llm-studio/0.1.0");
    curl_easy_setopt(curl, CURLOPT_FAILONERROR, 1L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 0L);  // No overall timeout for large models

    const CURLcode res = curl_easy_perform(curl);
    curl_easy_cleanup(curl);
    out.close();

    if (res != CURLE_OK) {
        last_error_ = "Download failed: " + std::string(curl_easy_strerror(res));
        fs::remove(dest);
        return false;
    }

    scanForModels();
    last_error_.clear();
    return true;
#endif
}

bool ModelManager::deleteModel(const std::string& model_path) {
    try {
        fs::path file_path(model_path);
        if (fs::exists(file_path) && fs::is_regular_file(file_path)) {
            fs::remove(file_path);
            scanForModels();
            return true;
        }
    } catch (const std::exception& e) {
        // Log error
    }
    return false;
}

void ModelManager::scanForModels() {
    cached_models_.clear();

    try {
        if (fs::exists(models_dir_) && fs::is_directory(models_dir_)) {
            scanDirectory(models_dir_);
        }
    } catch (const std::exception& e) {
        // Log error
    }
}

void ModelManager::scanDirectory(const std::string& path) {
    try {
        for (const auto& entry : fs::directory_iterator(path)) {
            if (entry.is_regular_file() && isModelFile(entry.path().filename().string())) {
                ModelInfo info;
                info.path = entry.path().string();
                info.name = entry.path().filename().string();
                info.size_bytes = entry.file_size();

                // Detect type
                std::string ext = entry.path().extension().string();
                std::transform(ext.begin(), ext.end(), ext.begin(), ::tolower);
                if (ext == ".gguf") info.type = "GGUF";
                else if (ext == ".ggml") info.type = "GGML";
                else if (ext == ".bin") info.type = "GPTQ";
                else if (ext == ".safetensors") info.type = "SafeTensors";
                else info.type = "Unknown";

                cached_models_.push_back(info);
            }
        }
    } catch (const std::exception& e) {
        // Log error
    }
}

bool ModelManager::isModelFile(const std::string& filename) const {
    std::string lower = filename;
    std::transform(lower.begin(), lower.end(), lower.begin(), ::tolower);

    const std::vector<std::string> extensions = {
        ".gguf", ".ggml", ".bin", ".safetensors"
    };

    for (const auto& ext : extensions) {
        if (lower.size() >= ext.size() &&
            lower.compare(lower.size() - ext.size(), ext.size(), ext) == 0) {
            return true;
        }
    }
    return false;
}

} // namespace haven
