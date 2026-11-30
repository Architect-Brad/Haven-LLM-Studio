# Changelog

All notable changes to Haven LLM Studio will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-11-30

### Fixed
- **CI is green again.** `npm ci` no longer crashes on `app-builder-bin`'s prerelease metadata (pinned to stable `4.2.0`).
- Native core now compiles against a pinned llama.cpp revision (`918fe468…`) instead of floating `master`; the N-API addon links against the fetched headers and shared libraries.
- Smoke test runs via `bash smoke-test.sh` on runners where the executable bit is lost.
- GitHub Pages deploy workflow disabled; Vercel is the canonical landing-page deployment.

## [Unreleased]

### Added
- N-API bridge for native C++ ↔ Node.js inference engine integration
- Native embedding support (`/v1/embeddings` endpoint with llama.cpp)
- React-based desktop UI with Vite build pipeline
- Mobile app with Zustand state management and Haven API client
- HuggingFace model browser with search and download (mobile)
- Delta-based real-time CPU monitoring
- Streaming SSE with proper error handling and client disconnect cleanup
- Chat template formatting with system prompt support
- Unit test suite for server services
- Benchmark suite for performance measurement
- `setup.sh` script for automated project initialization
- `.env.example` for configuration management
- Model metadata extraction from native layer

### Fixed
- HuggingFace downloader redirect handling
- SystemMonitor CPU calculation (was cumulative, now delta-based)
- Electron security navigation rules
- Desktop app dev mode loading

### Changed
- Server services wired to native layer with graceful mock fallback
- Mobile app connected to real Haven server via axios client
- Desktop UI fully functional with fetch + WebSocket integration
- Build system updated with Vite for React UI

## [0.2.0] - 2026-11-29

### Added
- Real GGUF metadata parsing, surfaced through the model manager and API
- Jinja-subset chat templates derived from GGUF metadata
- Cancellable, atomic HuggingFace downloads with SSE progress reporting
- MCP stdio tool calling with an OpenAI-style function calling loop
- Cluster routing for distributing inference across nodes
- Platinum Mist brand theme for the desktop UI

### Fixed
- Deployment fixes for packaged and containerized installs

### Security
- VPAN hardening
- Security fixes across the server and desktop app

## [0.1.0] - 2026-01-01

### Added
- Initial project structure
- Core inference engine (llama.cpp wrapper)
- Express.js API server with OpenAI-compatible endpoints
- Electron desktop app skeleton
- React Native mobile app skeleton
- HuggingFace downloader utility
- System monitoring service
- CMake build configuration
- Documentation (README, SETUP, CONTRIBUTING)
