#include "elysia/live2d/live2d_engine.hpp"

#include "elysia/common/json_rpc.hpp"

#include <algorithm>

namespace elysia::live2d {

namespace {

void mergeStagePatchInto(StageState& target, const StagePatch& patch) {
  if (patch.windX.has_value()) target.windX = *patch.windX;
  if (patch.windY.has_value()) target.windY = *patch.windY;
  if (patch.gravityX.has_value()) target.gravityX = *patch.gravityX;
  if (patch.gravityY.has_value()) target.gravityY = *patch.gravityY;
  if (patch.physicsSpeed.has_value()) target.physicsSpeed = *patch.physicsSpeed;
  if (patch.bgMode.has_value()) target.bgMode = *patch.bgMode;
  if (patch.bgColor.has_value()) target.bgColor = *patch.bgColor;
  if (patch.bgAlpha.has_value()) target.bgAlpha = *patch.bgAlpha;
  if (patch.bgImage.has_value()) target.bgImage = *patch.bgImage;
  if (patch.isFpsOverlayEnabled.has_value()) {
    target.isFpsOverlayEnabled = *patch.isFpsOverlayEnabled;
  }
}

void mergeWindowPatchInto(WindowState& target, const WindowPatch& patch) {
  if (patch.width.has_value()) target.width = *patch.width;
  if (patch.height.has_value()) target.height = *patch.height;
  if (patch.posX.has_value()) target.posX = *patch.posX;
  if (patch.posY.has_value()) target.posY = *patch.posY;
  if (patch.isTransparent.has_value()) target.isTransparent = *patch.isTransparent;
  if (patch.isAlwaysOnTop.has_value()) target.isAlwaysOnTop = *patch.isAlwaysOnTop;
  if (patch.isClickThrough.has_value()) target.isClickThrough = *patch.isClickThrough;
  if (patch.isLocked.has_value()) target.isLocked = *patch.isLocked;
}

const ValidatedMotion* findMotionMatch(const std::vector<ValidatedMotion>& motions,
                                       std::string_view name,
                                       std::string_view group,
                                       std::optional<std::size_t> index) {
  if (!name.empty()) {
    for (const auto& motion : motions) {
      if (motion.name == name) {
        return &motion;
      }
    }
  }
  if (!group.empty()) {
    for (const auto& motion : motions) {
      if (motion.group == group && (!index.has_value() || motion.index == *index)) {
        return &motion;
      }
    }
  }
  return nullptr;
}

EngineOperationResult commitExtraMotionLocked(ValidatedModelPackage& model,
                                              std::string_view group,
                                              std::string_view name,
                                              const std::filesystem::path& canonicalPath) {
  if (!name.empty()) {
    const auto existing = std::find_if(
        model.motions.begin(), model.motions.end(),
        [name](const ValidatedMotion& entry) { return entry.name == name; });
    if (existing != model.motions.end()) {
      existing->canonicalPath = canonicalPath;
      return {ValidationErrorKind::None, {}, existing->name};
    }
  }
  if (model.motions.size() >= MAX_MOTION_COUNT) {
    return {ValidationErrorKind::ResourceLimit, "Motion count limit (256) reached", {}};
  }

  const std::string groupText = group.empty() ? std::string("Extra") : std::string(group);
  std::size_t nextIndex = 0;
  for (const auto& motion : model.motions) {
    if (motion.group == groupText) {
      nextIndex = std::max(nextIndex, motion.index + 1);
    }
  }
  const std::string resolvedName =
      name.empty() ? (groupText + "/" + std::to_string(nextIndex)) : std::string(name);
  model.motions.push_back(ValidatedMotion{resolvedName, groupText, nextIndex, canonicalPath});
  return {ValidationErrorKind::None, {}, resolvedName};
}

bool hasWindowGeometryChanged(const WindowState& before, const WindowState& after) noexcept {
  return before.posX != after.posX || before.posY != after.posY || before.width != after.width ||
         before.height != after.height;
}

bool hasStageStateChanged(const StageState& before, const StageState& after) noexcept {
  return before.windX != after.windX || before.windY != after.windY ||
         before.gravityX != after.gravityX || before.gravityY != after.gravityY ||
         before.physicsSpeed != after.physicsSpeed || before.bgMode != after.bgMode ||
         before.bgColor != after.bgColor || before.bgAlpha != after.bgAlpha ||
         before.bgImage != after.bgImage ||
         before.isFpsOverlayEnabled != after.isFpsOverlayEnabled;
}

bool hasTransformStateChanged(const TransformState& before, const TransformState& after) noexcept {
  return before.scale != after.scale || before.offsetX != after.offsetX ||
         before.offsetY != after.offsetY;
}

common::JsonValue serializeStageNotificationParams(const StageState& stage,
                                                   const TransformState& transform) {
  common::JsonObject stageObj;
  stageObj.emplace("windX", common::JsonValue(stage.windX));
  stageObj.emplace("windY", common::JsonValue(stage.windY));
  stageObj.emplace("gravityX", common::JsonValue(stage.gravityX));
  stageObj.emplace("gravityY", common::JsonValue(stage.gravityY));
  stageObj.emplace("physicsSpeed", common::JsonValue(stage.physicsSpeed));
  stageObj.emplace("bgMode", common::JsonValue(stage.bgMode));
  stageObj.emplace("bgColor", common::JsonValue(stage.bgColor));
  stageObj.emplace("bgAlpha", common::JsonValue(stage.bgAlpha));
  stageObj.emplace("bgImage", common::JsonValue(stage.bgImage));
  stageObj.emplace("fpsOverlay", common::JsonValue(stage.isFpsOverlayEnabled));

  common::JsonObject transformObj;
  transformObj.emplace("scale", common::JsonValue(transform.scale));
  transformObj.emplace("offsetX", common::JsonValue(transform.offsetX));
  transformObj.emplace("offsetY", common::JsonValue(transform.offsetY));

  common::JsonObject root;
  root.emplace("stage", common::JsonValue(std::move(stageObj)));
  root.emplace("transform", common::JsonValue(std::move(transformObj)));
  return common::JsonValue(std::move(root));
}

}  // namespace

Live2dEngine::Live2dEngine(std::unique_ptr<IRenderBackend> backend,
                           std::filesystem::path modelsDir,
                           std::filesystem::path stageBackgroundDir)
    : backend_(std::move(backend)),
      isModelsDirPinned_(!modelsDir.empty()),
      isStageBgDirPinned_(!stageBackgroundDir.empty()),
      env_{{}, std::move(modelsDir), std::move(stageBackgroundDir)} {
  backend_->setCallbacks(RenderBackendCallbacks{
      [this](int posX, int posY, int width, int height) {
        notifyWindowMoved(posX, posY, width, height);
      },
      [this](const StageState& stage, const TransformState& transform) {
        notifyStageChanged(stage, transform);
      },
      [this](std::string_view code, std::string_view message, bool isFatal) {
        notifyExecutorError(code, message, isFatal);
      },
  });
}

Live2dEngine::~Live2dEngine() {
  setNotificationSink({});
  stop();
}

void Live2dEngine::setNotificationSink(NotificationSink sink) {
  std::lock_guard<std::mutex> lock(notificationMutex_);
  notificationSink_ = std::move(sink);
}

void Live2dEngine::notifyWindowMoved(int posX, int posY, int width, int height) {
  WindowState updated;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    window_.posX = posX;
    window_.posY = posY;
    window_.width = width;
    window_.height = height;
    updated = window_;
  }
  emitWindowMovedNotification(updated);
}

void Live2dEngine::notifyStageChanged(const StageState& stage, const TransformState& transform) {
  StageState updatedStage;
  TransformState updatedTransform;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stage_ = stage;
    transform_ = transform;
    updatedStage = stage_;
    updatedTransform = transform_;
  }
  emitStageChangedNotification(updatedStage, updatedTransform);
}

void Live2dEngine::notifyExecutorError(std::string_view code,
                                       std::string_view message,
                                       bool isFatal) {
  common::JsonObject params;
  if (!code.empty()) {
    params.emplace("code", common::JsonValue(code));
  }
  params.emplace("message", common::JsonValue(message));
  params.emplace("fatal", common::JsonValue(isFatal));
  emitNotification(
      common::buildJsonRpcNotification("executor.error", common::JsonValue(std::move(params))));
}

std::string Live2dEngine::start() {
  return backend_->start();
}

void Live2dEngine::stop() {
  backend_->stop();
}

std::string Live2dEngine::getBackendName() const {
  return backend_->getBackendName();
}

std::vector<std::string> Live2dEngine::getCapabilities() const {
  return backend_->getCapabilities();
}

ModelValidationResult Live2dEngine::loadModel(std::string_view relativePath) {
  std::filesystem::path rootDir;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    rootDir = env_.modelsDir;
  }

  ModelValidationResult validated = validateModelPackage(rootDir, relativePath);
  if (!validated.isOk()) {
    return validated;
  }

  const std::string backendError = backend_->loadModel(*validated.package);
  if (!backendError.empty()) {
    notifyExecutorError("MODEL_LOAD_FAILED", backendError, false);
    return {ValidationErrorKind::InvalidModel, backendError, std::nullopt};
  }

  std::lock_guard<std::mutex> lock(mutex_);
  loadedModel_ = validated.package;
  currentExpression_ = std::nullopt;
  activeMotion_.clear();
  return validated;
}

std::vector<std::string> Live2dEngine::listModels() const {
  std::filesystem::path rootDir;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    rootDir = env_.modelsDir;
  }
  return scanModelsDirectory(rootDir);
}

EngineOperationResult Live2dEngine::loadExtraExpression(std::string_view name,
                                                        std::string_view relativeFile) {
  std::filesystem::path modelRoot;
  std::filesystem::path expectedModel3Path;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!loadedModel_.has_value()) {
      return {ValidationErrorKind::InvalidModel, "No Live2D model is currently loaded", {}};
    }
    const bool isExistingName = std::any_of(
        loadedModel_->expressions.begin(), loadedModel_->expressions.end(),
        [name](const ValidatedExpression& entry) { return entry.name == name; });
    if (!isExistingName && loadedModel_->expressions.size() >= MAX_EXPRESSION_COUNT) {
      return {ValidationErrorKind::ResourceLimit, "Expression count limit (128) reached", {}};
    }
    modelRoot = loadedModel_->canonicalModelRoot;
    expectedModel3Path = loadedModel_->canonicalModel3Path;
  }

  const auto assetRes = validateExtraModelAsset(modelRoot, relativeFile);
  if (!assetRes.isOk()) {
    return {assetRes.errorKind, assetRes.errorMessage, {}};
  }

  std::lock_guard<std::mutex> lock(mutex_);
  if (!loadedModel_.has_value() || loadedModel_->canonicalModel3Path != expectedModel3Path) {
    return {ValidationErrorKind::InvalidModel, "Active model changed during loadExtra", {}};
  }
  const auto existing = std::find_if(
      loadedModel_->expressions.begin(), loadedModel_->expressions.end(),
      [name](const ValidatedExpression& entry) { return entry.name == name; });
  if (existing != loadedModel_->expressions.end()) {
    existing->canonicalPath = *assetRes.canonicalPath;
    return {ValidationErrorKind::None, {}, std::string(name)};
  }
  if (loadedModel_->expressions.size() >= MAX_EXPRESSION_COUNT) {
    return {ValidationErrorKind::ResourceLimit, "Expression count limit (128) reached", {}};
  }
  loadedModel_->expressions.push_back(
      ValidatedExpression{std::string(name), *assetRes.canonicalPath});
  return {ValidationErrorKind::None, {}, std::string(name)};
}

EngineOperationResult Live2dEngine::loadExtraMotion(std::string_view group,
                                                    std::string_view name,
                                                    std::string_view relativeFile) {
  std::filesystem::path modelRoot;
  std::filesystem::path expectedModel3Path;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!loadedModel_.has_value()) {
      return {ValidationErrorKind::InvalidModel, "No Live2D model is currently loaded", {}};
    }
    const bool isExistingName =
        !name.empty() &&
        std::any_of(loadedModel_->motions.begin(), loadedModel_->motions.end(),
                    [name](const ValidatedMotion& entry) { return entry.name == name; });
    if (!isExistingName && loadedModel_->motions.size() >= MAX_MOTION_COUNT) {
      return {ValidationErrorKind::ResourceLimit, "Motion count limit (256) reached", {}};
    }
    modelRoot = loadedModel_->canonicalModelRoot;
    expectedModel3Path = loadedModel_->canonicalModel3Path;
  }

  const auto assetRes = validateExtraModelAsset(modelRoot, relativeFile);
  if (!assetRes.isOk()) {
    return {assetRes.errorKind, assetRes.errorMessage, {}};
  }

  std::lock_guard<std::mutex> lock(mutex_);
  if (!loadedModel_.has_value() || loadedModel_->canonicalModel3Path != expectedModel3Path) {
    return {ValidationErrorKind::InvalidModel, "Active model changed during loadExtra", {}};
  }
  return commitExtraMotionLocked(*loadedModel_, group, name, *assetRes.canonicalPath);
}

EngineOperationResult Live2dEngine::setExpression(std::string_view name) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!loadedModel_.has_value()) {
    return {ValidationErrorKind::InvalidModel, "No Live2D model is currently loaded", {}};
  }
  const auto found = std::find_if(
      loadedModel_->expressions.begin(), loadedModel_->expressions.end(),
      [name](const ValidatedExpression& entry) { return entry.name == name; });
  if (found == loadedModel_->expressions.end()) {
    return {ValidationErrorKind::InvalidModel, "Unknown expression: " + std::string(name), {}};
  }
  currentExpression_ = found->name;
  backend_->applyExpression(found->name);
  return {ValidationErrorKind::None, {}, found->name};
}

void Live2dEngine::resetExpression() {
  std::lock_guard<std::mutex> lock(mutex_);
  currentExpression_ = std::nullopt;
  backend_->applyExpression(std::nullopt);
}

EngineOperationResult Live2dEngine::playMotion(std::string_view name,
                                               std::string_view group,
                                               std::optional<std::size_t> index) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!loadedModel_.has_value()) {
    return {ValidationErrorKind::InvalidModel, "No Live2D model is currently loaded", {}};
  }
  const ValidatedMotion* matched = findMotionMatch(loadedModel_->motions, name, group, index);
  if (matched == nullptr) {
    return {ValidationErrorKind::InvalidModel, "Requested Live2D motion not found", {}};
  }
  activeMotion_ = matched->name;
  backend_->triggerMotion(matched->name);
  return {ValidationErrorKind::None, {}, matched->name};
}

void Live2dEngine::applyLipSync(float mouthOpenY) noexcept {
  backend_->setMouthOpenY(mouthOpenY);
}

TransformState Live2dEngine::applyTransform(std::optional<double> scale,
                                            std::optional<double> offsetX,
                                            std::optional<double> offsetY) {
  TransformState updated;
  StageState currentStage;
  bool isChanged = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    const TransformState before = transform_;
    if (scale.has_value()) {
      transform_.scale = std::clamp(*scale, MIN_SCALE_FACTOR, MAX_SCALE_FACTOR);
    }
    if (offsetX.has_value()) transform_.offsetX = *offsetX;
    if (offsetY.has_value()) transform_.offsetY = *offsetY;
    backend_->applyTransform(transform_);
    updated = transform_;
    currentStage = stage_;
    isChanged = hasTransformStateChanged(before, transform_);
  }
  if (isChanged) {
    emitStageChangedNotification(currentStage, updated);
  }
  return updated;
}

StageUpdateResult Live2dEngine::applyStagePatch(const StagePatch& patch) {
  std::filesystem::path bgRoot;
  std::string effectiveBgImage;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    bgRoot = env_.stageBackgroundDir;
    effectiveBgImage = patch.bgImage.value_or(stage_.bgImage);
  }

  const bool hasExplicitBgImage = patch.bgImage.has_value() && !patch.bgImage->empty();
  const bool isEnteringImageMode =
      patch.bgMode.has_value() && *patch.bgMode == "image" && !effectiveBgImage.empty();
  if (hasExplicitBgImage || isEnteringImageMode) {
    const auto bgCheck = validateStageBackgroundImage(bgRoot, effectiveBgImage);
    if (!bgCheck.isOk()) {
      return {bgCheck.errorKind, bgCheck.errorMessage, {}};
    }
  }

  StageState updatedStage;
  TransformState currentTransform;
  bool isChanged = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    const StageState before = stage_;
    mergeStagePatchInto(stage_, patch);
    backend_->applyStage(stage_);
    updatedStage = stage_;
    currentTransform = transform_;
    isChanged = hasStageStateChanged(before, stage_);
  }
  if (isChanged) {
    emitStageChangedNotification(updatedStage, currentTransform);
  }
  return {ValidationErrorKind::None, {}, updatedStage};
}

WindowState Live2dEngine::applyWindowPatch(const WindowPatch& patch) {
  WindowState updated;
  bool isGeometryChanged = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    const WindowState before = window_;
    mergeWindowPatchInto(window_, patch);
    backend_->applyWindow(window_);
    updated = window_;
    isGeometryChanged = hasWindowGeometryChanged(before, window_);
  }
  if (isGeometryChanged) {
    emitWindowMovedNotification(updated);
  }
  return updated;
}

void Live2dEngine::setLocked(bool isLocked) {
  std::lock_guard<std::mutex> lock(mutex_);
  window_.isLocked = isLocked;
  backend_->applyWindow(window_);
}

DisplayOverlayState Live2dEngine::showDisplay(DisplayOverlayState nextDisplay) {
  std::lock_guard<std::mutex> lock(mutex_);
  display_ = std::move(nextDisplay);
  backend_->showDisplay(display_);
  return display_;
}

Live2dEnvironment Live2dEngine::setEnvironment(std::optional<std::string> webuiUrl,
                                               std::optional<std::filesystem::path> bgDir,
                                               std::optional<std::filesystem::path> modelsDir) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (webuiUrl.has_value()) {
    env_.webuiUrl = std::move(*webuiUrl);
  }
  if (bgDir.has_value() && !isStageBgDirPinned_) {
    env_.stageBackgroundDir = std::move(*bgDir);
  }
  if (modelsDir.has_value() && !isModelsDirPinned_) {
    env_.modelsDir = std::move(*modelsDir);
  }
  return env_;
}

Live2dStatusSnapshot Live2dEngine::getStatusSnapshot() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return buildStatusSnapshotLocked();
}

Live2dStatusSnapshot Live2dEngine::buildStatusSnapshotLocked() const {
  Live2dStatusSnapshot snapshot{};
  snapshot.isLoaded = loadedModel_.has_value();
  if (loadedModel_.has_value()) {
    snapshot.modelPath = loadedModel_->relativeModelPath;
    for (const auto& expr : loadedModel_->expressions) {
      snapshot.expressions.push_back(expr.name);
    }
    for (const auto& motion : loadedModel_->motions) {
      snapshot.motions.push_back(motion.name);
    }
    snapshot.diagnostics = loadedModel_->diagnostics;
  }
  snapshot.currentExpression = currentExpression_;
  snapshot.activeMotion = activeMotion_;
  snapshot.mouthOpenY = backend_->getCurrentMouthOpenY();
  snapshot.lipSyncUpdates = backend_->getLipSyncUpdateCount();
  snapshot.fps = backend_->getCurrentFps();
  snapshot.transform = transform_;
  snapshot.stage = stage_;
  snapshot.window = window_;
  snapshot.display = display_;
  snapshot.features = backend_->getCapabilities();
  return snapshot;
}

void Live2dEngine::emitNotification(std::string_view notificationJson) const {
  NotificationSink sinkCopy;
  {
    std::lock_guard<std::mutex> lock(notificationMutex_);
    sinkCopy = notificationSink_;
  }
  if (sinkCopy) {
    sinkCopy(notificationJson);
  }
}

void Live2dEngine::emitWindowMovedNotification(const WindowState& window) const {
  common::JsonObject params;
  params.emplace("x", common::JsonValue(static_cast<std::int64_t>(window.posX)));
  params.emplace("y", common::JsonValue(static_cast<std::int64_t>(window.posY)));
  params.emplace("width", common::JsonValue(static_cast<std::int64_t>(window.width)));
  params.emplace("height", common::JsonValue(static_cast<std::int64_t>(window.height)));
  emitNotification(
      common::buildJsonRpcNotification("window.moved", common::JsonValue(std::move(params))));
}

void Live2dEngine::emitStageChangedNotification(const StageState& stage,
                                                const TransformState& transform) const {
  emitNotification(common::buildJsonRpcNotification(
      "live2d.stageChanged", serializeStageNotificationParams(stage, transform)));
}

}  // namespace elysia::live2d
