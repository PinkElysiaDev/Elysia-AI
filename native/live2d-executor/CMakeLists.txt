add_library(elysia_live2d_core STATIC
  src/cli_options.cpp
  src/image_header.cpp
  src/live2d_engine.cpp
  src/live2d_rpc_handler.cpp
  src/model_validator.cpp
  src/stub_render_backend.cpp
)

set(ELYSIA_RESOLVED_CUBISM_SDK "${CUBISM_SDK_PATH}")
if(NOT ELYSIA_RESOLVED_CUBISM_SDK AND DEFINED ENV{CUBISM_SDK_PATH})
  set(ELYSIA_RESOLVED_CUBISM_SDK "$ENV{CUBISM_SDK_PATH}")
endif()

if(ELYSIA_RESOLVED_CUBISM_SDK)
  if(NOT EXISTS "${ELYSIA_RESOLVED_CUBISM_SDK}/Core/include" OR
     NOT EXISTS "${ELYSIA_RESOLVED_CUBISM_SDK}/Framework/src")
    message(FATAL_ERROR
      "CUBISM_SDK_PATH is set to '${ELYSIA_RESOLVED_CUBISM_SDK}', but Core/include or Framework/src was not found.")
  endif()
  message(STATUS "Live2D Cubism Native SDK detected at: ${ELYSIA_RESOLVED_CUBISM_SDK}")
  target_include_directories(elysia_live2d_core PRIVATE
    "${ELYSIA_RESOLVED_CUBISM_SDK}/Core/include"
    "${ELYSIA_RESOLVED_CUBISM_SDK}/Framework/src"
  )
  target_compile_definitions(elysia_live2d_core PUBLIC ELYSIA_HAS_CUBISM_SDK=1)
else()
  if(WIN32)
    message(STATUS "CUBISM_SDK_PATH not provided; building elysia-live2d-executor with Win32 D3D11/DirectComposition shell (transparent clear frame) and --headless stub.")
  else()
    message(STATUS "CUBISM_SDK_PATH not provided; building elysia-live2d-executor with --headless stub render backend.")
  endif()
endif()

target_include_directories(elysia_live2d_core
  PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
)

target_link_libraries(elysia_live2d_core PUBLIC elysia_common)
if(WIN32)
  target_sources(elysia_live2d_core PRIVATE src/win32_d3d11_render_backend.cpp)
  target_link_libraries(elysia_live2d_core PUBLIC d3d11 dxgi dcomp user32 gdi32)
endif()
elysia_configure_target(elysia_live2d_core)

add_executable(elysia-live2d-executor
  src/main.cpp
)

target_link_libraries(elysia-live2d-executor PRIVATE elysia_live2d_core)
elysia_configure_target(elysia-live2d-executor)

if(ELYSIA_BUILD_NATIVE_TESTS)
  add_executable(elysia-live2d-unit-tests
    tests/unit_tests.cpp
  )
  target_link_libraries(elysia-live2d-unit-tests PRIVATE elysia_live2d_core)
  elysia_configure_target(elysia-live2d-unit-tests)
  add_test(NAME elysia_live2d_unit_tests COMMAND elysia-live2d-unit-tests)
endif()
