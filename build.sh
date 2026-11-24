#!/bin/bash

# Haven LLM Studio - Build Script
# Automates the build process for all platforms

set -e

echo "╔══════════════════════════════════════════════════════════╗"
echo "║         Haven LLM Studio - Build Script                  ║"
echo "╚══════════════════════════════════════════════════════════╝"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Functions
log_info() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

log_warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

check_dependency() {
    if ! command -v $1 &> /dev/null; then
        log_error "$1 is not installed. Please install it first."
        exit 1
    fi
}

# Check dependencies
log_info "Checking dependencies..."
check_dependency node
check_dependency npm
check_dependency cmake

# Check for submodule
if [ ! -d "native/third_party/llama.cpp" ]; then
    log_warn "llama.cpp submodule not found. Initializing..."
    git submodule update --init --recursive
fi

# Parse arguments
BUILD_TYPE="all"
CMAKE_ARGS=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --core)
            BUILD_TYPE="core"
            shift
            ;;
        --server)
            BUILD_TYPE="server"
            shift
            ;;
        --app)
            BUILD_TYPE="app"
            shift
            ;;
        --mobile)
            BUILD_TYPE="mobile"
            shift
            ;;
        --cuda)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_CUDA_SUPPORT=ON"
            shift
            ;;
        --metal)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_METAL_SUPPORT=ON"
            shift
            ;;
        --vulkan)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_VULKAN_SUPPORT=ON"
            shift
            ;;
        --rocm)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_ROCM_SUPPORT=ON"
            shift
            ;;
        --avx512)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_AVX512_SUPPORT=ON"
            shift
            ;;
        --avx2)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_AVX2_SUPPORT=ON"
            shift
            ;;
        --arm)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_ARM_NEON_SUPPORT=ON"
            shift
            ;;
        --igpu)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_IGPU_SUPPORT=ON"
            shift
            ;;
        --multi-gpu)
            CMAKE_ARGS="$CMAKE_ARGS -DHAVEN_MULTI_GPU=ON"
            shift
            ;;
        --clean)
            log_info "Cleaning build directories..."
            rm -rf dist native/build native/build-cmake release
            log_info "Clean complete"
            exit 0
            ;;
        --help)
            echo "Usage: ./build.sh [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  --core      Build native core only"
            echo "  --server    Build server only"
            echo "  --app       Build desktop app only"
            echo "  --mobile    Build mobile app only"
            echo "  --cuda      Enable CUDA support"
            echo "  --metal     Enable Metal support (macOS)"
            echo "  --vulkan    Enable Vulkan support"
            echo "  --rocm      Enable ROCm support (AMD)"
            echo "  --avx512    Enable AVX512 CPU instructions"
            echo "  --avx2      Enable AVX2 CPU instructions"
            echo "  --arm       Enable ARM NEON (Raspberry Pi, SBCs)"
            echo "  --igpu      Optimize for integrated GPUs"
            echo "  --multi-gpu Enable multi-GPU layer splitting"
            echo "  --clean     Clean build directories"
            echo "  --help      Show this help"
            echo ""
            echo "Backend flags can be combined (e.g. --arm --igpu)."
            exit 0
            ;;
        *)
            log_error "Unknown option: $1"
            exit 1
            ;;
    esac
done

# Build native core + N-API addon
build_core() {
    log_info "Building native core..."
    
    cd native
    cmake -B build-cmake $CMAKE_ARGS
    cmake --build build-cmake --config Release
    cd ..
    
    log_info "Native core built successfully"

    log_info "Building N-API addon (haven_core.node)..."
    npm run build:native-addon
    if [ -f "native/build/Release/haven_core.node" ]; then
        log_info "N-API addon built successfully"
    else
        log_error "N-API addon build produced no native/build/Release/haven_core.node"
        exit 1
    fi
}

# Build server
build_server() {
    log_info "Building server..."
    npm run build:server
    log_info "Server built successfully"
}

# Build desktop app
build_app() {
    log_info "Building desktop app..."
    if npm run build:app; then
        log_info "Desktop app built successfully"
        if [ -d release ]; then
            log_info "Packages available in release/"
            ls -la release/
        fi
    else
        log_warn "Desktop app packaging failed (electron-builder may be unavailable)."
        log_warn "The UI was still built — run 'npm run app:desktop' to launch in dev mode."
    fi
}

# Build mobile app
build_mobile() {
    log_info "Preparing mobile app..."
    cd mobile
    npm install
    log_info "Mobile app ready. Run 'cd mobile && npm start' to start the Expo development server"
    cd ..
}

# Main build process
case $BUILD_TYPE in
    core)
        build_core
        ;;
    server)
        build_server
        ;;
    app)
        build_app
        ;;
    mobile)
        build_mobile
        ;;
    all)
        build_core
        build_server
        build_app
        log_info ""
        log_info "════════════════════════════════════════"
        log_info "  Build Complete! 🎉"
        log_info "════════════════════════════════════════"
        log_info ""
        log_info "Next steps:"
        log_info "  1. Add models to ~/.haven/models/"
        log_info "  2. Run: npm run dev"
        log_info "  3. Or start server: npm run server"
        log_info ""
        ;;
esac

exit 0
