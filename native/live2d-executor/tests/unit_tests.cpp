#include "elysia/common/json_rpc.hpp"
#include "elysia/common/ws_server.hpp"
#include "elysia/live2d/cli_options.hpp"
#include "elysia/live2d/image_header.hpp"
#include "elysia/live2d/live2d_engine.hpp"
#include "elysia/live2d/model_validator.hpp"
#include "elysia/live2d/render_backend.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace {

constexpr std::uint32_t TEST_PNG_WIDTH = 1024;
constexpr std::uint32_t TEST_PNG_HEIGHT = 2048;
constexpr std::uint32_t TEST_JPEG_WIDTH = 640;
constexpr std::uint32_t TEST_JPEG_HEIGHT = 480;
constexpr std::uint32_t OVERSIZED_EDGE_PX = 8193;
constexpr std::uint32_t PIXEL_BOMB_EDGE_PX = 6000;
constexpr std::size_t DEEP_NEST_EXCEEDING_LIMIT = 18;
constexpr std::uint32_t BYTE_MASK = 0xFFU;
constexpr std::uint32_t SHIFT_8 = 8;
constexpr std::uint32_t SHIFT_16 = 16;
constexpr std::uint32_t SHIFT_24 = 24;
constexpr float TEST_MOUTH_VALUE = 0.65f;
constexpr float LIPSYNC_CLAMP_EPSILON = 0.001f;

int g_failureCount = 0;

void assertCondition(bool isPassed, const char* label) {
  if (!isPassed) {
    std::cerr << "[FAIL] " << label << "\n";
    ++g_failureCount;
  }
}

std::vector<std::uint8_t> buildMinimalPngHeader(std::uint32_t width, std::uint32_t height) {
  return {
      0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
      'I',  'H',  'D',  'R',  static_cast<std::uint8_t>((width >> SHIFT_24) & BYTE_MASK),
      static_cast<std::uint8_t>((width >> SHIFT_16) & BYTE_MASK),
      static_cast<std::uint8_t>((width >> SHIFT_8) & BYTE_MASK),
      static_cast<std::uint8_t>(width & BYTE_MASK),
      static_cast<std::uint8_t>((height >> SHIFT_24) & BYTE_MASK),
      static_cast<std::uint8_t>((height >> SHIFT_16) & BYTE_MASK),
      static_cast<std::uint8_t>((height >> SHIFT_8) & BYTE_MASK),
      static_cast<std::uint8_t>(height & BYTE_MASK),
      0x08, 0x06, 0x00, 0x00, 0x00,
  };
}

std::vector<std::uint8_t> buildMinimalJpegHeader(std::uint16_t width, std::uint16_t height) {
  return {
      0xFF, 0xD8,
      0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00,
      0xFF, 0xC0, 0x00, 0x0B, 0x08,
      static_cast<std::uint8_t>((height >> SHIFT_8) & BYTE_MASK),
      static_cast<std::uint8_t>(height & BYTE_MASK),
      static_cast<std::uint8_t>((width >> SHIFT_8) & BYTE_MASK),
      static_cast<std::uint8_t>(width & BYTE_MASK),
      0x03, 0x01, 0x11, 0x00,
      0xFF, 0xD9,
  };
}

void writeBinaryFile(const std::filesystem::path& filePath,
                     const std::vector<std::uint8_t>& bytes) {
  std::filesystem::create_directories(filePath.parent_path());
  std::ofstream stream(filePath, std::ios::binary);
  stream.write(reinterpret_cast<const char*>(bytes.data()),
               static_cast<std::streamsize>(bytes.size()));
}

void writeTextFile(const std::filesystem::path& filePath, std::string_view text) {
  std::filesystem::create_directories(filePath.parent_path());
  std::ofstream stream(filePath, std::ios::binary);
  stream.write(text.data(), static_cast<std::streamsize>(text.size()));
}

void testImageHeaderParsing() {
  const auto pngBytes = buildMinimalPngHeader(TEST_PNG_WIDTH, TEST_PNG_HEIGHT);
  const auto pngRes = elysia::live2d::parseImageHeaderBytes(pngBytes);
  assertCondition(pngRes.hasDimensions() && pngRes.dimensions->width == TEST_PNG_WIDTH &&
                      pngRes.dimensions->height == TEST_PNG_HEIGHT &&
                      pngRes.dimensions->format == "png",
                  "PNG IHDR dimensions parsed accurately");

  const auto jpegBytes = buildMinimalJpegHeader(static_cast<std::uint16_t>(TEST_JPEG_WIDTH),
                                                static_cast<std::uint16_t>(TEST_JPEG_HEIGHT));
  const auto jpegRes = elysia::live2d::parseImageHeaderBytes(jpegBytes);
  assertCondition(jpegRes.hasDimensions() && jpegRes.dimensions->width == TEST_JPEG_WIDTH &&
                      jpegRes.dimensions->height == TEST_JPEG_HEIGHT &&
                      jpegRes.dimensions->format == "jpeg",
                  "JPEG SOF0 dimensions parsed accurately");

  const std::vector<std::uint8_t> forged{'N', 'O', 'T', 'P', 'N', 'G', 0, 1, 2, 3};
  assertCondition(!elysia::live2d::parseImageHeaderBytes(forged).hasDimensions(),
                  "Forged image signature rejected");

  const auto zeroPng = buildMinimalPngHeader(0, TEST_PNG_HEIGHT);
  assertCondition(!elysia::live2d::parseImageHeaderBytes(zeroPng).hasDimensions(),
                  "Zero-dimension PNG rejected");

  const std::vector<std::uint8_t> jpegGarbagePrefix{
      0xFF, 0xD8, 'G',  'A',  'R',  'B',  'A',  'G',  'E',
      0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x01, 0x00, 0x01, 0x00,
      0x03, 0x01, 0x11, 0x00, 0xFF, 0xD9,
  };
  assertCondition(!elysia::live2d::parseImageHeaderBytes(jpegGarbagePrefix).hasDimensions(),
                  "JPEG with garbage bytes after SOI rejected");

  const std::vector<std::uint8_t> jpegStuffedZero{
      0xFF, 0xD8, 0xFF, 0x00, 0x00, 0x04, 0x00, 0x00,
      0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x01, 0x00, 0x01, 0x00,
      0x03, 0x01, 0x11, 0x00, 0xFF, 0xD9,
  };
  assertCondition(!elysia::live2d::parseImageHeaderBytes(jpegStuffedZero).hasDimensions(),
                  "JPEG with illegal 0xFF 0x00 marker in header rejected");

  const std::vector<std::uint8_t> jpegDuplicateSoi{
      0xFF, 0xD8, 0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08,
      0x01, 0x00, 0x01, 0x00, 0x03, 0x01, 0x11, 0x00, 0xFF, 0xD9,
  };
  assertCondition(!elysia::live2d::parseImageHeaderBytes(jpegDuplicateSoi).hasDimensions(),
                  "JPEG with duplicate SOI marker rejected");
}

void seedBaseHaruModel(const std::filesystem::path& modelDir) {
  writeTextFile(modelDir / "haru.moc3", "MOC3_TEST_BINARY");
  writeBinaryFile(modelDir / "textures/tex0.png",
                  buildMinimalPngHeader(TEST_PNG_WIDTH, TEST_PNG_HEIGHT));
  writeTextFile(modelDir / "expressions/happy.exp3.json", R"({"Type":"Live2D Expression"})");
  writeTextFile(modelDir / "motions/idle.motion3.json", R"({"Version":3})");
}

void testValidModelAndDiagnostics(const std::filesystem::path& modelsDir,
                                  const std::filesystem::path& modelDir) {
  writeTextFile(
      modelDir / "haru.model3.json",
      R"({"Version":3,"FileReferences":{"Moc":"haru.moc3","Textures":["textures/tex0.png"],)"
      R"("Expressions":[{"Name":"happy","File":"expressions/happy.exp3.json"},)"
      R"({"Name":"missing_expr","File":"expressions/missing.exp3.json"}],)"
      R"("Motions":{"Idle":[{"File":"motions/idle.motion3.json"}]}}})");

  const auto validRes = elysia::live2d::validateModelPackage(modelsDir, "haru/haru.model3.json");
  assertCondition(validRes.isOk(), "Valid model with missing optional expression loads");
  assertCondition(validRes.package->expressions.size() == 1 &&
                      validRes.package->diagnostics.size() == 1,
                  "Missing optional expression recorded in diagnostics");
}

void testScanDepthLimit(const std::filesystem::path& modelsDir) {
  std::filesystem::path deepDir = modelsDir;
  for (std::size_t depth = 0; depth < DEEP_NEST_EXCEEDING_LIMIT; ++depth) {
    deepDir /= "d";
  }
  writeTextFile(deepDir / "deep.model3.json", "{}");
  const auto listed = elysia::live2d::scanModelsDirectory(modelsDir);
  bool hasDeepModel = false;
  for (const auto& entry : listed) {
    if (entry.find("deep.model3.json") != std::string::npos) {
      hasDeepModel = true;
    }
  }
  assertCondition(!hasDeepModel, "Directory scan respects MAX_SCAN_DEPTH=16");
}

void testModelValidatorSecurityAndLimits() {
  const auto tempRoot = std::filesystem::temp_directory_path() / "elysia_live2d_unit_test";
  std::error_code ec;
  std::filesystem::remove_all(tempRoot, ec);
  const auto modelsDir = tempRoot / "models";
  const auto modelDir = modelsDir / "haru";
  seedBaseHaruModel(modelDir);
  testValidModelAndDiagnostics(modelsDir, modelDir);

  writeTextFile(
      modelDir / "escape.model3.json",
      R"({"Version":3,"FileReferences":{"Moc":"../../outside.moc3","Textures":["textures/tex0.png"]}})");
  assertCondition(elysia::live2d::validateModelPackage(modelsDir, "haru/escape.model3.json")
                          .errorKind == elysia::live2d::ValidationErrorKind::PathEscape,
                  "Parent traversal in Moc rejected as PathEscape");

  writeBinaryFile(modelDir / "textures/huge.png",
                  buildMinimalPngHeader(OVERSIZED_EDGE_PX, TEST_PNG_HEIGHT));
  writeTextFile(
      modelDir / "huge_edge.model3.json",
      R"({"Version":3,"FileReferences":{"Moc":"haru.moc3","Textures":["textures/huge.png"]}})");
  assertCondition(elysia::live2d::validateModelPackage(modelsDir, "haru/huge_edge.model3.json")
                          .errorKind == elysia::live2d::ValidationErrorKind::ResourceLimit,
                  "Texture > 8192px rejected as ResourceLimit");

  writeBinaryFile(modelDir / "textures/p1.png",
                  buildMinimalPngHeader(PIXEL_BOMB_EDGE_PX, PIXEL_BOMB_EDGE_PX));
  writeBinaryFile(modelDir / "textures/p2.png",
                  buildMinimalPngHeader(PIXEL_BOMB_EDGE_PX, PIXEL_BOMB_EDGE_PX));
  writeTextFile(
      modelDir / "pixel_bomb.model3.json",
      R"({"Version":3,"FileReferences":{"Moc":"haru.moc3","Textures":["textures/p1.png","textures/p2.png"]}})");
  assertCondition(elysia::live2d::validateModelPackage(modelsDir, "haru/pixel_bomb.model3.json")
                          .errorKind == elysia::live2d::ValidationErrorKind::ResourceLimit,
                  "Total texture pixels > 64M rejected as ResourceLimit");

  testScanDepthLimit(modelsDir);
  std::filesystem::remove_all(tempRoot, ec);
}

void verifyExpressionLimitAndMotionFallback(elysia::live2d::Live2dEngine& engine) {
  for (std::size_t idx = 1; idx < elysia::live2d::MAX_EXPRESSION_COUNT; ++idx) {
    assertCondition(
        engine.loadExtraExpression("expr_" + std::to_string(idx), "expressions/happy.exp3.json")
            .isOk(),
        "Fill expression slots up to 128");
  }
  assertCondition(engine.loadExtraExpression("expr_1", "expressions/happy.exp3.json").isOk(),
                  "In-place expression update succeeds at 128 capacity");
  assertCondition(
      engine.loadExtraExpression("expr_overflow", "expressions/happy.exp3.json").errorKind ==
          elysia::live2d::ValidationErrorKind::ResourceLimit,
      "129th distinct expression rejected with ResourceLimit");

  const auto motionRes = engine.playMotion("missing_name", "Idle", 0);
  assertCondition(motionRes.isOk() && motionRes.resolvedName == "Idle/0",
                  "playMotion falls back to group/index when explicit name misses");

  engine.setLocked(true);
  elysia::live2d::WindowPatch widthOnly{};
  widthOnly.width = elysia::live2d::DEFAULT_WINDOW_WIDTH;
  assertCondition(engine.applyWindowPatch(widthOnly).isLocked,
                  "WindowPatch preserves locked field atomically");
}

void testEnginePinnedBgInPlaceExtraAndFallback() {
  const auto tempRoot = std::filesystem::temp_directory_path() / "elysia_live2d_engine_reg_test";
  std::error_code ec;
  std::filesystem::remove_all(tempRoot, ec);
  const auto modelsDir = tempRoot / "models";
  const auto safeBgDir = tempRoot / "safe_bg";
  const auto evilBgDir = tempRoot / "evil_bg";
  const auto modelDir = modelsDir / "haru";
  seedBaseHaruModel(modelDir);
  writeBinaryFile(safeBgDir / "ok.png", buildMinimalPngHeader(TEST_PNG_WIDTH, TEST_PNG_HEIGHT));
  writeBinaryFile(evilBgDir / "secret.png", buildMinimalPngHeader(TEST_PNG_WIDTH, TEST_PNG_HEIGHT));
  testValidModelAndDiagnostics(modelsDir, modelDir);

  elysia::live2d::Live2dEngine engine(elysia::live2d::createRenderBackend(true), modelsDir,
                                      safeBgDir);
  assertCondition(engine.start().empty(), "Regression engine starts");
  assertCondition(engine.loadModel("haru/haru.model3.json").isOk(), "Regression model loads");

  engine.setEnvironment(std::nullopt, evilBgDir, evilBgDir);
  elysia::live2d::StagePatch evilStage{};
  evilStage.bgMode = "image";
  evilStage.bgImage = "secret.png";
  assertCondition(!engine.applyStagePatch(evilStage).isOk(),
                  "Pinned --bg-dir ignores setEnv bgDir override");

  elysia::live2d::StagePatch okStage{};
  okStage.bgMode = "image";
  okStage.bgImage = "ok.png";
  assertCondition(engine.applyStagePatch(okStage).isOk(), "Safe stage background loads");
  std::filesystem::remove(safeBgDir / "ok.png", ec);
  elysia::live2d::StagePatch resetStage{};
  resetStage.bgMode = "transparent";
  assertCondition(engine.applyStagePatch(resetStage).isOk(),
                  "Switching to transparent succeeds when old bgImage deleted");

  verifyExpressionLimitAndMotionFallback(engine);
  engine.stop();
  std::filesystem::remove_all(tempRoot, ec);
}

void setProcessEnvVar(const char* name, const char* value) {
#ifdef _WIN32
  _putenv_s(name, value != nullptr ? value : "");
#else
  if (value != nullptr && value[0] != '\0') {
    setenv(name, value, 1);
  } else {
    unsetenv(name);
  }
#endif
}

bool containsCapability(const std::vector<std::string>& caps, std::string_view expected) {
  return std::find(caps.begin(), caps.end(), expected) != caps.end();
}

void testHonestHeadlessStubAndDesktopBackendMetadata() {
  const auto tempRoot = std::filesystem::temp_directory_path() / "elysia_live2d_stub_honesty_test";
  std::error_code ec;
  std::filesystem::remove_all(tempRoot, ec);
  const auto modelsDir = tempRoot / "models";
  const auto modelDir = modelsDir / "haru";
  seedBaseHaruModel(modelDir);
  testValidModelAndDiagnostics(modelsDir, modelDir);

  auto stub = elysia::live2d::createRenderBackend(true);
  assertCondition(stub->getBackendName() == "stub-headless",
                  "Headless stub reports backend name 'stub-headless'");
  const auto caps = stub->getCapabilities();
  assertCondition(caps.size() == 1 && caps.front() == "headless-stub",
                  "Headless stub honestly reports only ['headless-stub'] capabilities");

  elysia::live2d::Live2dEngine engine(std::move(stub), modelsDir, {});
  assertCondition(engine.start().empty(), "Headless engine starts cleanly");
  assertCondition(engine.getStatusSnapshot().fps == 0.0,
                  "Headless engine reports fps == 0.0 before load");
  assertCondition(engine.loadModel("haru/haru.model3.json").isOk(), "Headless engine loads model");
  const auto loadedSnap = engine.getStatusSnapshot();
  assertCondition(loadedSnap.fps == 0.0,
                  "Headless engine honestly reports fps == 0.0 even after loadModel");
  assertCondition(loadedSnap.features.size() == 1 && loadedSnap.features.front() == "headless-stub",
                  "Status snapshot honestly reports ['headless-stub']");
  engine.stop();

#ifdef _WIN32
  auto desktop = elysia::live2d::createRenderBackend(false);
  const auto desktopCaps = desktop->getCapabilities();
  assertCondition(desktop->getBackendName() == "d3d11-win32" ||
                      desktop->getBackendName() == "d3d11-cubism",
                  "Windows non-headless backend selects Win32 D3D11 backend");
  assertCondition(!containsCapability(desktopCaps, "headless-stub") &&
                      containsCapability(desktopCaps, "transparent") &&
                      containsCapability(desktopCaps, "always-on-top") &&
                      containsCapability(desktopCaps, "click-through") &&
                      containsCapability(desktopCaps, "position") &&
                      containsCapability(desktopCaps, "lip-sync"),
                  "Windows desktop backend advertises real D3D11/DirectComposition capabilities");
#endif

  std::filesystem::remove_all(tempRoot, ec);
}

void testOutboundNotificationsAndWsBroadcastWiring() {
  std::vector<std::string> frames;
  elysia::live2d::Live2dEngine engine(elysia::live2d::createRenderBackend(true), {}, {});
  engine.setNotificationSink(
      [&frames](std::string_view payload) { frames.emplace_back(payload); });
  assertCondition(engine.start().empty(), "Notification test engine starts");

  // 1. User drag callback -> window.moved notification
  constexpr int DRAG_X = 120;
  constexpr int DRAG_Y = 240;
  constexpr int DRAG_W = 800;
  constexpr int DRAG_H = 960;
  engine.notifyWindowMoved(DRAG_X, DRAG_Y, DRAG_W, DRAG_H);
  assertCondition(frames.size() == 1, "notifyWindowMoved emits exactly 1 notification");
  if (!frames.empty()) {
    const auto parsed = elysia::common::parseJsonRpcRequest(frames.back());
    assertCondition(parsed.hasRequest() && parsed.request->isNotification() &&
                        parsed.request->method == "window.moved",
                    "Emitted window.moved is a valid JSON-RPC 2.0 notification");
    const auto* xField = parsed.request->params.findField("x");
    const auto* yField = parsed.request->params.findField("y");
    const auto* wField = parsed.request->params.findField("width");
    const auto* hField = parsed.request->params.findField("height");
    assertCondition(xField != nullptr && xField->asInt64() == DRAG_X && yField != nullptr &&
                        yField->asInt64() == DRAG_Y && wField != nullptr &&
                        wField->asInt64() == DRAG_W && hField != nullptr &&
                        hField->asInt64() == DRAG_H,
                    "window.moved carries exact x/y/width/height geometry");
  }

  // 2. Identical geometry applyWindowPatch does NOT emit redundant window.moved
  elysia::live2d::WindowPatch sameGeom{};
  sameGeom.posX = DRAG_X;
  sameGeom.posY = DRAG_Y;
  sameGeom.width = DRAG_W;
  sameGeom.height = DRAG_H;
  engine.applyWindowPatch(sameGeom);
  assertCondition(frames.size() == 1, "No-op window geometry patch emits no duplicate window.moved");

  // 3. Stage & transform changes emit live2d.stageChanged
  constexpr double TEST_PHYSICS = 1.75;
  elysia::live2d::StagePatch stagePatch{};
  stagePatch.physicsSpeed = TEST_PHYSICS;
  assertCondition(engine.applyStagePatch(stagePatch).isOk(), "applyStagePatch succeeds");
  assertCondition(frames.size() == 2, "applyStagePatch emits live2d.stageChanged");
  if (frames.size() >= 2) {
    const auto parsed = elysia::common::parseJsonRpcRequest(frames.back());
    const auto* stageObj = parsed.hasRequest() ? parsed.request->params.findField("stage") : nullptr;
    const auto* speedField = stageObj != nullptr ? stageObj->findField("physicsSpeed") : nullptr;
    assertCondition(parsed.hasRequest() && parsed.request->method == "live2d.stageChanged" &&
                        speedField != nullptr &&
                        std::abs(speedField->asNumber().value_or(0.0) - TEST_PHYSICS) <
                            LIPSYNC_CLAMP_EPSILON,
                    "live2d.stageChanged carries updated stage.physicsSpeed");
  }

  // 4. Executor error emits executor.error
  engine.notifyExecutorError("GPU_DEVICE_LOST", "Simulated device reset", true);
  assertCondition(frames.size() == 3, "notifyExecutorError emits executor.error");
  if (frames.size() >= 3) {
    const auto parsed = elysia::common::parseJsonRpcRequest(frames.back());
    const auto* codeField = parsed.hasRequest() ? parsed.request->params.findField("code") : nullptr;
    const auto* fatalField =
        parsed.hasRequest() ? parsed.request->params.findField("fatal") : nullptr;
    assertCondition(parsed.hasRequest() && parsed.request->method == "executor.error" &&
                        codeField != nullptr && codeField->asString() == "GPU_DEVICE_LOST" &&
                        fatalField != nullptr && fatalField->asBool() == true,
                    "executor.error carries code, message, and fatal flag");
  }

  // 5. Verify wiring directly into WsServer::broadcastText is lock-safe
  elysia::common::WsServer wsServer(elysia::common::WsServerConfig{
      0, "unit-test-token",
      [](std::uint64_t, std::string_view) { return elysia::common::WsMessageResponse{}; }});
  assertCondition(wsServer.start().empty(), "Loopback WsServer starts for broadcast wiring test");
  engine.setNotificationSink([&wsServer](std::string_view msg) { wsServer.broadcastText(msg); });
  engine.notifyWindowMoved(DRAG_X + 10, DRAG_Y + 10, DRAG_W, DRAG_H);
  engine.setNotificationSink({});
  wsServer.stop();
  engine.stop();
}

void testEngineStateAndCliOptions() {
  constexpr std::array<const char*, 6> VALID_ARGS{
      "elysia-live2d-executor", "--port", "19276", "--token", "tok", "--headless"};
  const auto cliRes =
      elysia::live2d::parseCliOptions(static_cast<int>(VALID_ARGS.size()), VALID_ARGS.data());
  assertCondition(cliRes.hasOptions() &&
                      cliRes.options->port == elysia::live2d::DEFAULT_LIVE2D_EXECUTOR_PORT &&
                      cliRes.options->isHeadless,
                  "Live2D CLI valid options parsed");

  const char* prevEnv = std::getenv(elysia::live2d::LIVE2D_TOKEN_ENV_VAR);
  const std::string savedEnv = prevEnv != nullptr ? std::string(prevEnv) : std::string{};
  setProcessEnvVar(elysia::live2d::LIVE2D_TOKEN_ENV_VAR, "env-secret-live2d-token");
  constexpr std::array<const char*, 4> ENV_ONLY_ARGS{
      "elysia-live2d-executor", "--port", "19276", "--headless"};
  const auto envCliRes =
      elysia::live2d::parseCliOptions(static_cast<int>(ENV_ONLY_ARGS.size()), ENV_ONLY_ARGS.data());
  setProcessEnvVar(elysia::live2d::LIVE2D_TOKEN_ENV_VAR,
                   savedEnv.empty() ? nullptr : savedEnv.c_str());
  assertCondition(envCliRes.hasOptions() &&
                      envCliRes.options->bearerToken == "env-secret-live2d-token",
                  "Live2D CLI reads bearer token from ELYSIA_LIVE2D_TOKEN without --token argv");

  auto backend = elysia::live2d::createRenderBackend(true);
  elysia::live2d::Live2dEngine engine(std::move(backend), {}, {});
  assertCondition(engine.start().empty(), "Stub render backend starts cleanly");
  engine.applyLipSync(TEST_MOUTH_VALUE);
  const auto snap = engine.getStatusSnapshot();
  assertCondition(std::abs(snap.mouthOpenY - TEST_MOUTH_VALUE) < LIPSYNC_CLAMP_EPSILON &&
                      snap.lipSyncUpdates == 1,
                  "Engine lipSync updates mouthOpenY and counter");
  engine.stop();
}

}  // namespace

int main() {
  testImageHeaderParsing();
  testModelValidatorSecurityAndLimits();
  testEnginePinnedBgInPlaceExtraAndFallback();
  testHonestHeadlessStubAndDesktopBackendMetadata();
  testOutboundNotificationsAndWsBroadcastWiring();
  testEngineStateAndCliOptions();

  if (g_failureCount > 0) {
    std::cerr << "[elysia-live2d-unit-tests] FAILED with " << g_failureCount << " error(s).\n";
    return 1;
  }
  std::cout << "[elysia-live2d-unit-tests] ALL PASSED.\n";
  return 0;
}
