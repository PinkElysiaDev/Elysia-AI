#include "elysia/live2d/live2d_rpc_handler.hpp"

#include <cctype>
#include <chrono>
#include <cmath>
#include <string>

namespace elysia::live2d {

namespace {

constexpr std::size_t HEX_COLOR_LEN = 7;
constexpr double MIN_UNIT_FLOAT = 0.0;
constexpr double MAX_UNIT_FLOAT = 1.0;
constexpr int MIN_WINDOW_COORD = -16384;
constexpr int MAX_WINDOW_COORD = 16384;

std::string_view getPlatformTag() noexcept {
#ifdef _WIN32
  return "win32";
#elif defined(__APPLE__)
  return "darwin";
#else
  return "linux";
#endif
}

std::int64_t getCurrentEpochMillis() noexcept {
  const auto now = std::chrono::system_clock::now().time_since_epoch();
  return std::chrono::duration_cast<std::chrono::milliseconds>(now).count();
}

int mapValidationErrorCode(ValidationErrorKind kind) noexcept {
  switch (kind) {
    case ValidationErrorKind::PathEscape: return common::JSONRPC_PATH_FORBIDDEN;
    case ValidationErrorKind::ResourceLimit: return JSONRPC_RESOURCE_LIMIT;
    case ValidationErrorKind::InvalidModel: return common::JSONRPC_DECODE_ERROR;
    case ValidationErrorKind::None: return common::JSONRPC_INTERNAL_ERROR;
  }
  return common::JSONRPC_INTERNAL_ERROR;
}

bool isValidHexColor(std::string_view color) noexcept {
  if (color.size() != HEX_COLOR_LEN || color.front() != '#') {
    return false;
  }
  for (std::size_t idx = 1; idx < HEX_COLOR_LEN; ++idx) {
    if (std::isxdigit(static_cast<unsigned char>(color[idx])) == 0) {
      return false;
    }
  }
  return true;
}

bool isValidBgMode(std::string_view bgMode) noexcept {
  return bgMode == "transparent" || bgMode == "color" || bgMode == "image";
}

common::JsonArray toJsonStringArray(const std::vector<std::string>& items) {
  common::JsonArray array;
  array.reserve(items.size());
  for (const auto& item : items) {
    array.emplace_back(item);
  }
  return array;
}

common::JsonValue serializeTransform(const TransformState& state) {
  common::JsonObject fields;
  fields.emplace("scale", common::JsonValue(state.scale));
  fields.emplace("offsetX", common::JsonValue(state.offsetX));
  fields.emplace("offsetY", common::JsonValue(state.offsetY));
  return common::JsonValue(std::move(fields));
}

common::JsonValue serializeStage(const StageState& state) {
  common::JsonObject fields;
  fields.emplace("windX", common::JsonValue(state.windX));
  fields.emplace("windY", common::JsonValue(state.windY));
  fields.emplace("gravityX", common::JsonValue(state.gravityX));
  fields.emplace("gravityY", common::JsonValue(state.gravityY));
  fields.emplace("physicsSpeed", common::JsonValue(state.physicsSpeed));
  fields.emplace("bgMode", common::JsonValue(state.bgMode));
  fields.emplace("bgColor", common::JsonValue(state.bgColor));
  fields.emplace("bgAlpha", common::JsonValue(state.bgAlpha));
  fields.emplace("bgImage", common::JsonValue(state.bgImage));
  fields.emplace("fpsOverlay", common::JsonValue(state.isFpsOverlayEnabled));
  return common::JsonValue(std::move(fields));
}

common::JsonValue serializeWindow(const WindowState& state) {
  common::JsonObject fields;
  fields.emplace("width", common::JsonValue(state.width));
  fields.emplace("height", common::JsonValue(state.height));
  fields.emplace("x", common::JsonValue(state.posX));
  fields.emplace("y", common::JsonValue(state.posY));
  fields.emplace("transparent", common::JsonValue(state.isTransparent));
  fields.emplace("alwaysOnTop", common::JsonValue(state.isAlwaysOnTop));
  fields.emplace("clickThrough", common::JsonValue(state.isClickThrough));
  fields.emplace("locked", common::JsonValue(state.isLocked));
  return common::JsonValue(std::move(fields));
}

common::JsonValue serializeDisplay(const DisplayOverlayState& state) {
  common::JsonObject fields;
  fields.emplace("text", common::JsonValue(state.text));
  fields.emplace("style", common::JsonValue(state.style));
  fields.emplace("emotion", common::JsonValue(state.emotion));
  fields.emplace("durationMs", common::JsonValue(state.durationMs));
  return common::JsonValue(std::move(fields));
}

common::JsonValue serializeStatusSnapshot(const Live2dStatusSnapshot& snapshot) {
  common::JsonObject fields;
  fields.emplace("loaded", common::JsonValue(snapshot.isLoaded));
  fields.emplace("path", common::JsonValue(snapshot.modelPath));
  fields.emplace("expressions", common::JsonValue(toJsonStringArray(snapshot.expressions)));
  fields.emplace("motions", common::JsonValue(toJsonStringArray(snapshot.motions)));
  fields.emplace("currentExpression",
                 snapshot.currentExpression.has_value()
                     ? common::JsonValue(*snapshot.currentExpression)
                     : common::JsonValue(nullptr));
  fields.emplace("activeMotion", common::JsonValue(snapshot.activeMotion));
  fields.emplace("mouthOpenY", common::JsonValue(static_cast<double>(snapshot.mouthOpenY)));
  fields.emplace("lipSyncUpdates", common::JsonValue(snapshot.lipSyncUpdates));
  fields.emplace("fps", common::JsonValue(snapshot.fps));
  fields.emplace("locked", common::JsonValue(snapshot.window.isLocked));
  fields.emplace("transform", serializeTransform(snapshot.transform));
  fields.emplace("stage", serializeStage(snapshot.stage));
  fields.emplace("window", serializeWindow(snapshot.window));
  fields.emplace("display", serializeDisplay(snapshot.display));
  fields.emplace("features", common::JsonValue(toJsonStringArray(snapshot.features)));
  fields.emplace("diagnostics", common::JsonValue(toJsonStringArray(snapshot.diagnostics)));
  return common::JsonValue(std::move(fields));
}

bool isOptionalFiniteDoubleParsed(const common::JsonValue& params,
                                  std::string_view key,
                                  std::optional<double>& targetOut,
                                  std::string& errorOut) {
  const auto* field = params.findField(key);
  if (field == nullptr) {
    return true;
  }
  const auto number = field->asNumber();
  if (!number.has_value() || !std::isfinite(*number)) {
    errorOut = "Field '" + std::string(key) + "' must be a finite number";
    return false;
  }
  targetOut = *number;
  return true;
}

bool isOptionalStringApplied(const common::JsonValue& params,
                             std::string_view key,
                             std::string& targetOut,
                             std::string& errorOut) {
  const auto* field = params.findField(key);
  if (field == nullptr) {
    return true;
  }
  const auto text = field->asString();
  if (!text.has_value()) {
    errorOut = "Field '" + std::string(key) + "' must be a string";
    return false;
  }
  targetOut = std::string(*text);
  return true;
}

bool isOptionalBoolParsed(const common::JsonValue& params,
                          std::string_view key,
                          std::optional<bool>& targetOut,
                          std::string& errorOut) {
  const auto* field = params.findField(key);
  if (field == nullptr) {
    return true;
  }
  const auto booleanValue = field->asBool();
  if (!booleanValue.has_value()) {
    errorOut = "Field '" + std::string(key) + "' must be a boolean";
    return false;
  }
  targetOut = *booleanValue;
  return true;
}

bool isOptionalIntParsed(const common::JsonValue& params,
                         std::string_view key,
                         int minVal,
                         int maxVal,
                         std::optional<int>& targetOut,
                         std::string& errorOut) {
  const auto* field = params.findField(key);
  if (field == nullptr) {
    return true;
  }
  const auto parsed = field->asInt64();
  if (!parsed.has_value() || *parsed < minVal || *parsed > maxVal) {
    errorOut = "Field '" + std::string(key) + "' is out of integer range";
    return false;
  }
  targetOut = static_cast<int>(*parsed);
  return true;
}

bool isStagePatchParsed(const common::JsonValue& params,
                        StagePatch& patchOut,
                        std::string& errorOut) {
  const bool hasValidNumbers =
      isOptionalFiniteDoubleParsed(params, "windX", patchOut.windX, errorOut) &&
      isOptionalFiniteDoubleParsed(params, "windY", patchOut.windY, errorOut) &&
      isOptionalFiniteDoubleParsed(params, "gravityX", patchOut.gravityX, errorOut) &&
      isOptionalFiniteDoubleParsed(params, "gravityY", patchOut.gravityY, errorOut) &&
      isOptionalFiniteDoubleParsed(params, "physicsSpeed", patchOut.physicsSpeed, errorOut) &&
      isOptionalFiniteDoubleParsed(params, "bgAlpha", patchOut.bgAlpha, errorOut) &&
      isOptionalBoolParsed(params, "fpsOverlay", patchOut.isFpsOverlayEnabled, errorOut);
  if (!hasValidNumbers) {
    return false;
  }
  if (patchOut.physicsSpeed.has_value() &&
      (*patchOut.physicsSpeed < MIN_PHYSICS_SPEED || *patchOut.physicsSpeed > MAX_PHYSICS_SPEED)) {
    errorOut = "Field 'physicsSpeed' must be in [0.1, 3.0]";
    return false;
  }
  if (patchOut.bgAlpha.has_value() &&
      (*patchOut.bgAlpha < MIN_UNIT_FLOAT || *patchOut.bgAlpha > MAX_UNIT_FLOAT)) {
    errorOut = "Field 'bgAlpha' must be in [0.0, 1.0]";
    return false;
  }
  if (const auto* modeField = params.findField("bgMode")) {
    const auto modeText = modeField->asString();
    if (!modeText.has_value() || !isValidBgMode(*modeText)) {
      errorOut = "Field 'bgMode' must be 'transparent', 'color', or 'image'";
      return false;
    }
    patchOut.bgMode = std::string(*modeText);
  }
  if (const auto* colorField = params.findField("bgColor")) {
    const auto colorText = colorField->asString();
    if (!colorText.has_value() || !isValidHexColor(*colorText)) {
      errorOut = "Field 'bgColor' must be a #RRGGBB hex string";
      return false;
    }
    patchOut.bgColor = std::string(*colorText);
  }
  if (const auto* imageField = params.findField("bgImage")) {
    const auto imageText = imageField->asString();
    if (!imageText.has_value()) {
      errorOut = "Field 'bgImage' must be a string";
      return false;
    }
    patchOut.bgImage = std::string(*imageText);
  }
  return true;
}

}  // namespace

Live2dRpcHandler::Live2dRpcHandler(Live2dEngine& engine, std::function<void()> onShutdownRequested)
    : engine_(engine), onShutdownRequested_(std::move(onShutdownRequested)) {}

common::WsMessageResponse Live2dRpcHandler::handleTextMessage(std::uint64_t /*sessionId*/,
                                                              std::string_view rawMessage) {
  const auto parsed = common::parseJsonRpcRequest(rawMessage);
  if (!parsed.hasRequest()) {
    return {parsed.errorResponseJson, {}};
  }
  return dispatchRequest(*parsed.request);
}

common::WsMessageResponse Live2dRpcHandler::dispatchRequest(const common::JsonRpcRequest& req) {
  if (req.method == "system.hello") return handleHello(req);
  if (req.method == "system.ping") return handlePing(req);
  if (req.method == "system.shutdown") return handleShutdown(req);
  if (req.method == "live2d.load") return handleLoad(req);
  if (req.method == "live2d.status") return handleStatus(req);
  if (req.method == "live2d.list") return handleList(req);
  if (req.method == "live2d.loadExtra") return handleLoadExtra(req);
  if (req.method == "live2d.expression") return handleExpression(req);
  if (req.method == "live2d.resetExpression") return handleResetExpression(req);
  if (req.method == "live2d.motion") return handleMotion(req);
  if (req.method == "live2d.lipSync") return handleLipSync(req);
  if (req.method == "live2d.transform") return handleTransform(req);
  if (req.method == "live2d.setStage") return handleSetStage(req);
  if (req.method == "window.apply") return handleWindowApply(req);
  if (req.method == "live2d.lock") return handleLock(req);
  if (req.method == "display.show") return handleDisplayShow(req);
  if (req.method == "live2d.setEnv") return handleSetEnv(req);
  return buildErrorReply(req, common::JSONRPC_METHOD_NOT_FOUND,
                         "Unknown JSON-RPC method: " + req.method);
}

common::WsMessageResponse Live2dRpcHandler::buildReply(const common::JsonRpcRequest& req,
                                                       common::JsonValue result,
                                                       std::function<void()> afterSend) {
  if (req.isNotification()) {
    return {std::nullopt, std::move(afterSend)};
  }
  return {common::buildJsonRpcResult(*req.id, std::move(result)), std::move(afterSend)};
}

common::WsMessageResponse Live2dRpcHandler::buildErrorReply(const common::JsonRpcRequest& req,
                                                            int errorCode,
                                                            std::string_view message) {
  if (req.isNotification()) {
    return {std::nullopt, {}};
  }
  return {common::buildJsonRpcError(*req.id, errorCode, message), {}};
}

common::WsMessageResponse Live2dRpcHandler::handleHello(const common::JsonRpcRequest& req) {
  common::JsonObject payload;
  payload.emplace("protocolVersion", common::JsonValue(LIVE2D_EXECUTOR_PROTOCOL_VERSION));
  payload.emplace("role", common::JsonValue(LIVE2D_EXECUTOR_ROLE));
  payload.emplace("platform", common::JsonValue(getPlatformTag()));
  payload.emplace("backend", common::JsonValue(engine_.getBackendName()));
  payload.emplace("features", common::JsonValue(toJsonStringArray(engine_.getCapabilities())));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handlePing(const common::JsonRpcRequest& req) {
  common::JsonObject payload;
  payload.emplace("pong", common::JsonValue(true));
  payload.emplace("ts", common::JsonValue(getCurrentEpochMillis()));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleShutdown(const common::JsonRpcRequest& req) {
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  return buildReply(req, common::JsonValue(std::move(payload)), onShutdownRequested_);
}

common::WsMessageResponse Live2dRpcHandler::handleLoad(const common::JsonRpcRequest& req) {
  const auto* pathField = req.params.findField("path");
  if (pathField == nullptr) {
    pathField = req.params.findField("relativePath");
  }
  const auto modelPath = pathField != nullptr ? pathField->asString() : std::nullopt;
  if (!modelPath.has_value() || modelPath->empty()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'path' must be a non-empty relative .model3.json path");
  }

  const auto outcome = engine_.loadModel(*modelPath);
  if (!outcome.isOk()) {
    return buildErrorReply(req, mapValidationErrorCode(outcome.errorKind), outcome.errorMessage);
  }

  const auto snapshot = engine_.getStatusSnapshot();
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("live2d", serializeStatusSnapshot(snapshot));
  payload.emplace("diagnostics", common::JsonValue(toJsonStringArray(snapshot.diagnostics)));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleStatus(const common::JsonRpcRequest& req) {
  return buildReply(req, serializeStatusSnapshot(engine_.getStatusSnapshot()));
}

common::WsMessageResponse Live2dRpcHandler::handleList(const common::JsonRpcRequest& req) {
  common::JsonObject payload;
  payload.emplace("models", common::JsonValue(toJsonStringArray(engine_.listModels())));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleLoadExtra(const common::JsonRpcRequest& req) {
  const auto* typeField = req.params.findField("type");
  const auto* fileField = req.params.findField("file");
  const auto typeText = typeField != nullptr ? typeField->asString() : std::nullopt;
  const auto fileText = fileField != nullptr ? fileField->asString() : std::nullopt;
  if (!typeText.has_value() || !fileText.has_value() || fileText->empty()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "live2d.loadExtra requires string fields 'type' and 'file'");
  }

  const auto* nameField = req.params.findField("name");
  const auto* groupField = req.params.findField("group");
  const std::string_view nameView =
      (nameField != nullptr && nameField->asString().has_value()) ? *nameField->asString()
                                                                  : std::string_view{};
  const std::string_view groupView =
      (groupField != nullptr && groupField->asString().has_value()) ? *groupField->asString()
                                                                    : std::string_view{};

  EngineOperationResult opResult{};
  if (*typeText == "expression") {
    if (nameView.empty()) {
      return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                             "Extra expression requires non-empty 'name'");
    }
    opResult = engine_.loadExtraExpression(nameView, *fileText);
  } else if (*typeText == "motion") {
    opResult = engine_.loadExtraMotion(groupView, nameView, *fileText);
  } else {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'type' must be 'expression' or 'motion'");
  }

  if (!opResult.isOk()) {
    return buildErrorReply(req, mapValidationErrorCode(opResult.errorKind), opResult.errorMessage);
  }
  const auto snapshot = engine_.getStatusSnapshot();
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("name", common::JsonValue(opResult.resolvedName));
  payload.emplace("expressions", common::JsonValue(toJsonStringArray(snapshot.expressions)));
  payload.emplace("motions", common::JsonValue(toJsonStringArray(snapshot.motions)));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleExpression(const common::JsonRpcRequest& req) {
  const auto* nameField = req.params.findField("name");
  const auto nameText = nameField != nullptr ? nameField->asString() : std::nullopt;
  if (!nameText.has_value() || nameText->empty()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'name' must be a non-empty string");
  }
  const auto opResult = engine_.setExpression(*nameText);
  if (!opResult.isOk()) {
    return buildErrorReply(req, mapValidationErrorCode(opResult.errorKind), opResult.errorMessage);
  }
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("currentExpression", common::JsonValue(opResult.resolvedName));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleResetExpression(
    const common::JsonRpcRequest& req) {
  engine_.resetExpression();
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("currentExpression", common::JsonValue(nullptr));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleMotion(const common::JsonRpcRequest& req) {
  const auto* nameField = req.params.findField("name");
  const auto* groupField = req.params.findField("group");
  const auto* indexField = req.params.findField("index");
  const std::string_view nameView =
      (nameField != nullptr && nameField->asString().has_value()) ? *nameField->asString()
                                                                  : std::string_view{};
  const std::string_view groupView =
      (groupField != nullptr && groupField->asString().has_value()) ? *groupField->asString()
                                                                    : std::string_view{};
  std::optional<std::size_t> motionIndex;
  if (indexField != nullptr) {
    const auto parsedIdx = indexField->asInt64();
    if (!parsedIdx.has_value() || *parsedIdx < 0) {
      return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                             "Field 'index' must be a non-negative integer");
    }
    motionIndex = static_cast<std::size_t>(*parsedIdx);
  }
  if (nameView.empty() && groupView.empty()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "live2d.motion requires 'name' or 'group'");
  }

  const auto opResult = engine_.playMotion(nameView, groupView, motionIndex);
  if (!opResult.isOk()) {
    return buildErrorReply(req, mapValidationErrorCode(opResult.errorKind), opResult.errorMessage);
  }
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("motion", common::JsonValue(opResult.resolvedName));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleLipSync(const common::JsonRpcRequest& req) {
  const auto* mouthField = req.params.findField("mouthOpenY");
  const auto mouthNumber = mouthField != nullptr ? mouthField->asNumber() : std::nullopt;
  if (!mouthNumber.has_value() || !std::isfinite(*mouthNumber)) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'mouthOpenY' must be a finite number in [0, 1]");
  }
  engine_.applyLipSync(static_cast<float>(*mouthNumber));
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("mouthOpenY",
                  common::JsonValue(static_cast<double>(engine_.getStatusSnapshot().mouthOpenY)));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleTransform(const common::JsonRpcRequest& req) {
  std::optional<double> scale;
  std::optional<double> offsetX;
  std::optional<double> offsetY;
  std::string fieldError;
  if (!isOptionalFiniteDoubleParsed(req.params, "scale", scale, fieldError) ||
      !isOptionalFiniteDoubleParsed(req.params, "offsetX", offsetX, fieldError) ||
      !isOptionalFiniteDoubleParsed(req.params, "offsetY", offsetY, fieldError)) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, fieldError);
  }
  const auto updated = engine_.applyTransform(scale, offsetX, offsetY);
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("transform", serializeTransform(updated));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleSetStage(const common::JsonRpcRequest& req) {
  StagePatch patch{};
  std::string fieldError;
  if (!isStagePatchParsed(req.params, patch, fieldError)) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, fieldError);
  }
  const auto opResult = engine_.applyStagePatch(patch);
  if (!opResult.isOk()) {
    return buildErrorReply(req, mapValidationErrorCode(opResult.errorKind), opResult.errorMessage);
  }
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("stage", serializeStage(opResult.stage));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleWindowApply(const common::JsonRpcRequest& req) {
  WindowPatch patch{};
  std::string fieldError;
  const bool isValidPatch =
      isOptionalIntParsed(req.params, "width", MIN_WINDOW_SIZE, MAX_WINDOW_WIDTH, patch.width,
                          fieldError) &&
      isOptionalIntParsed(req.params, "height", MIN_WINDOW_SIZE, MAX_WINDOW_HEIGHT, patch.height,
                          fieldError) &&
      isOptionalIntParsed(req.params, "x", MIN_WINDOW_COORD, MAX_WINDOW_COORD, patch.posX,
                          fieldError) &&
      isOptionalIntParsed(req.params, "y", MIN_WINDOW_COORD, MAX_WINDOW_COORD, patch.posY,
                          fieldError) &&
      isOptionalBoolParsed(req.params, "transparent", patch.isTransparent, fieldError) &&
      isOptionalBoolParsed(req.params, "alwaysOnTop", patch.isAlwaysOnTop, fieldError) &&
      isOptionalBoolParsed(req.params, "clickThrough", patch.isClickThrough, fieldError) &&
      isOptionalBoolParsed(req.params, "locked", patch.isLocked, fieldError);
  if (!isValidPatch) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, fieldError);
  }
  const auto updated = engine_.applyWindowPatch(patch);
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("window", serializeWindow(updated));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleLock(const common::JsonRpcRequest& req) {
  const auto* lockField = req.params.findField("locked");
  const auto lockBool = lockField != nullptr ? lockField->asBool() : std::nullopt;
  if (!lockBool.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'locked' must be a boolean");
  }
  engine_.setLocked(*lockBool);
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("locked", common::JsonValue(*lockBool));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleDisplayShow(const common::JsonRpcRequest& req) {
  const auto* textField = req.params.findField("text");
  const auto textVal = textField != nullptr ? textField->asString() : std::nullopt;
  if (!textVal.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, "Field 'text' must be a string");
  }

  DisplayOverlayState nextDisplay{};
  nextDisplay.text = std::string(*textVal);
  std::string fieldError;
  if (!isOptionalStringApplied(req.params, "style", nextDisplay.style, fieldError) ||
      !isOptionalStringApplied(req.params, "emotion", nextDisplay.emotion, fieldError)) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, fieldError);
  }
  if (const auto* durField = req.params.findField("durationMs")) {
    const auto durVal = durField->asInt64();
    if (!durVal.has_value() || *durVal < 0) {
      return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                             "Field 'durationMs' must be a non-negative integer");
    }
    nextDisplay.durationMs = static_cast<std::uint64_t>(*durVal);
  }

  const auto updated = engine_.showDisplay(std::move(nextDisplay));
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("display", serializeDisplay(updated));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse Live2dRpcHandler::handleSetEnv(const common::JsonRpcRequest& req) {
  std::string urlText;
  std::string bgText;
  std::string modelsText;
  std::string fieldError;
  if (!isOptionalStringApplied(req.params, "webuiUrl", urlText, fieldError) ||
      !isOptionalStringApplied(req.params, "bgDir", bgText, fieldError) ||
      !isOptionalStringApplied(req.params, "modelsDir", modelsText, fieldError)) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, fieldError);
  }

  const auto toOptionalPath = [](bool isPresent, const std::string& raw) {
    return isPresent
               ? std::optional<std::filesystem::path>(
                     std::filesystem::path(std::u8string(raw.begin(), raw.end())))
               : std::nullopt;
  };
  const auto updated = engine_.setEnvironment(
      req.params.findField("webuiUrl") != nullptr ? std::optional<std::string>(urlText)
                                                  : std::nullopt,
      toOptionalPath(req.params.findField("bgDir") != nullptr, bgText),
      toOptionalPath(req.params.findField("modelsDir") != nullptr, modelsText));

  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("webuiUrl", common::JsonValue(updated.webuiUrl));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

}  // namespace elysia::live2d
