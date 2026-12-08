#include "elysia/live2d/live2d_engine.hpp"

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

}  // namespace

Live2dEngine::Live2dEngine(std::unique_ptr<IRenderBackend> backend,
                           std::filesystem::path modelsDir,
                           std::filesystem::path stageBackgroundDir)
    : backend_(std::move(backend)),
      isModelsDirPinned_(!modelsDir.empty()),
      isStageBgDirPinned_(!stageBackgroundDir.empty()),
      env_{{}, std::move(modelsDir), std::move(stageBackgroundDir)} {}

Live2dEngine::~Live2dEngine() {
  stop();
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
  std::lock_guard<std::mutex> lock(mutex_);
  if (scale.has_value()) {
    transform_.scale = std::clamp(*scale, MIN_SCALE_FACTOR, MAX_SCALE_FACTOR);
  }
  if (offsetX.has_value()) transform_.offsetX = *offsetX;
  if (offsetY.has_value()) transform_.offsetY = *offsetY;
  backend_->applyTransform(transform_);
  return transform_;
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

  std::lock_guard<std::mutex> lock(mutex_);
  mergeStagePatchInto(stage_, patch);
  backend_->applyStage(stage_);
  return {ValidationErrorKind::None, {}, stage_};
}

WindowState Live2dEngine::applyWindowPatch(const WindowPatch& patch) {
  std::lock_guard<std::mutex> lock(mutex_);
  mergeWindowPatchInto(window_, patch);
  backend_->applyWindow(window_);
  return window_;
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

}  // namespace elysia::live2d
