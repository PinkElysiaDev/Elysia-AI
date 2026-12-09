#pragma once

#include "elysia/live2d/model_validator.hpp"
#include "elysia/live2d/render_backend.hpp"

#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::live2d {

/** Partial optional update applied atomically to StageState under engine lock. */
struct StagePatch {
  std::optional<double> windX;
  std::optional<double> windY;
  std::optional<double> gravityX;
  std::optional<double> gravityY;
  std::optional<double> physicsSpeed;
  std::optional<std::string> bgMode;
  std::optional<std::string> bgColor;
  std::optional<double> bgAlpha;
  std::optional<std::string> bgImage;
  std::optional<bool> isFpsOverlayEnabled;
};

/** Partial optional update applied atomically to WindowState under engine lock. */
struct WindowPatch {
  std::optional<int> width;
  std::optional<int> height;
  std::optional<int> posX;
  std::optional<int> posY;
  std::optional<bool> isTransparent;
  std::optional<bool> isAlwaysOnTop;
  std::optional<bool> isClickThrough;
  std::optional<bool> isLocked;
};

/** Complete snapshot of the Live2D executor state exposed via live2d.status. */
struct Live2dStatusSnapshot {
  bool isLoaded = false;
  std::string modelPath;
  std::vector<std::string> expressions;
  std::vector<std::string> motions;
  std::optional<std::string> currentExpression;
  std::string activeMotion;
  float mouthOpenY = 0.0f;
  std::uint64_t lipSyncUpdates = 0;
  double fps = 0.0;
  TransformState transform;
  StageState stage;
  WindowState window;
  DisplayOverlayState display;
  std::vector<std::string> features;
  std::vector<std::string> diagnostics;
};

/** Outcome of an engine mutation returning either success or classified error. */
struct EngineOperationResult {
  ValidationErrorKind errorKind = ValidationErrorKind::None;
  std::string errorMessage;
  std::string resolvedName;

  /** Returns true iff the operation succeeded. */
  bool isOk() const noexcept { return errorKind == ValidationErrorKind::None; }
};

/** Outcome of applying a partial StagePatch atomically. */
struct StageUpdateResult {
  ValidationErrorKind errorKind = ValidationErrorKind::None;
  std::string errorMessage;
  StageState stage;

  /** Returns true iff the stage update succeeded. */
  bool isOk() const noexcept { return errorKind == ValidationErrorKind::None; }
};

/** Environment configuration injected via CLI or live2d.setEnv. */
struct Live2dEnvironment {
  std::string webuiUrl;
  std::filesystem::path modelsDir;
  std::filesystem::path stageBackgroundDir;
};

/** Callback receiving pre-serialized JSON-RPC 2.0 outbound notification frames. */
using NotificationSink = std::function<void(std::string_view notificationJson)>;

/**
 * Thread-safe coordinator owning validated Live2D model state, security boundaries,
 * stage/window/subtitle configuration, lip-sync parameter routing, and render backend lifecycle.
 */
class Live2dEngine {
 public:
  /**
   * Constructs a Live2D engine with an owned render backend and whitelisted directories.
   * Non-empty CLI-provided modelsDir and stageBackgroundDir are pinned against RPC override.
   *
   * @param backend Owned render backend implementation.
   * @param modelsDir Initial whitelisted models directory (pinned when non-empty).
   * @param stageBackgroundDir Initial whitelisted stage background image directory (pinned when non-empty).
   */
  Live2dEngine(std::unique_ptr<IRenderBackend> backend,
               std::filesystem::path modelsDir,
               std::filesystem::path stageBackgroundDir);

  ~Live2dEngine();

  Live2dEngine(const Live2dEngine&) = delete;
  Live2dEngine& operator=(const Live2dEngine&) = delete;

  /** Sets the outbound JSON-RPC notification sink (e.g. WsServer::broadcastText). */
  void setNotificationSink(NotificationSink sink);

  /** Updates cached window geometry and broadcasts a `window.moved` JSON-RPC notification. */
  void notifyWindowMoved(int posX, int posY, int width, int height);

  /** Updates cached stage/transform state and broadcasts a `live2d.stageChanged` notification. */
  void notifyStageChanged(const StageState& stage, const TransformState& transform);

  /** Broadcasts an `executor.error` JSON-RPC notification to all authenticated clients. */
  void notifyExecutorError(std::string_view code, std::string_view message, bool isFatal);

  /** Starts the render backend. Returns empty string on success. */
  std::string start();

  /** Stops the render backend cleanly. */
  void stop();

  /** Returns backend name reported in system.hello. */
  std::string getBackendName() const;

  /** Returns capability features[] reported in system.hello. */
  std::vector<std::string> getCapabilities() const;

  /** Validates and loads a .model3.json package relative to modelsDir. */
  ModelValidationResult loadModel(std::string_view relativePath);

  /** Lists all safe .model3.json packages under modelsDir up to MAX_SCAN_DEPTH. */
  std::vector<std::string> listModels() const;

  /** Loads or updates an extra expression JSON relative to the active model's root directory. */
  EngineOperationResult loadExtraExpression(std::string_view name, std::string_view relativeFile);

  /** Loads or updates an extra motion JSON relative to the active model's root directory. */
  EngineOperationResult loadExtraMotion(std::string_view group,
                                        std::string_view name,
                                        std::string_view relativeFile);

  /** Activates a loaded expression by name. */
  EngineOperationResult setExpression(std::string_view name);

  /** Clears the active expression back to default. */
  void resetExpression();

  /** Triggers a loaded motion preferring explicit name, falling back to group + optional index. */
  EngineOperationResult playMotion(std::string_view name,
                                   std::string_view group,
                                   std::optional<std::size_t> index);

  /** Applies a real-time mouthOpenY value in [0, 1] directly to the render backend. */
  void applyLipSync(float mouthOpenY) noexcept;

  /** Atomically merges optional scale/offset updates into TransformState under lock. */
  TransformState applyTransform(std::optional<double> scale,
                                std::optional<double> offsetX,
                                std::optional<double> offsetY);

  /** Atomically merges optional stage updates while confining bgImage to stageBackgroundDir. */
  StageUpdateResult applyStagePatch(const StagePatch& patch);

  /** Atomically merges optional window attribute updates under lock. */
  WindowState applyWindowPatch(const WindowPatch& patch);

  /** Sets window/stage lock state. */
  void setLocked(bool isLocked);

  /** Updates subtitle display overlay state. */
  DisplayOverlayState showDisplay(DisplayOverlayState nextDisplay);

  /** Updates environment settings (webuiUrl, plus bgDir/modelsDir only when not CLI-pinned). */
  Live2dEnvironment setEnvironment(std::optional<std::string> webuiUrl,
                                   std::optional<std::filesystem::path> bgDir,
                                   std::optional<std::filesystem::path> modelsDir);

  /** Captures a complete read-only snapshot of the current model and stage state. */
  Live2dStatusSnapshot getStatusSnapshot() const;

 private:
  Live2dStatusSnapshot buildStatusSnapshotLocked() const;
  void emitNotification(std::string_view notificationJson) const;
  void emitWindowMovedNotification(const WindowState& window) const;
  void emitStageChangedNotification(const StageState& stage, const TransformState& transform) const;

  std::unique_ptr<IRenderBackend> backend_;
  bool isModelsDirPinned_ = false;
  bool isStageBgDirPinned_ = false;

  mutable std::mutex notificationMutex_;
  NotificationSink notificationSink_;

  mutable std::mutex mutex_;
  Live2dEnvironment env_;
  std::optional<ValidatedModelPackage> loadedModel_;
  std::optional<std::string> currentExpression_;
  std::string activeMotion_;
  TransformState transform_;
  StageState stage_;
  WindowState window_;
  DisplayOverlayState display_;
};

}  // namespace elysia::live2d
