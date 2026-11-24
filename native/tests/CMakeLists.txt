# ── C++ Unit Tests ────────────────────────────────────────────────
enable_testing()

add_executable(haven-tests
    main.cpp
    test_inference_engine.cpp
    test_optimization_layer.cpp
    test_model_manager.cpp
)

target_link_libraries(haven-tests PRIVATE haven_core)

add_test(NAME haven-tests COMMAND haven-tests)
