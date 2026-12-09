#pragma once

#include "elysia/live2d/model_validator.hpp"

#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::live2d {

/** Default stage and window geometry constants per 63-plugin-live2d.md §4. */
inline constexpr int DEFAULT_WINDOW_WIDTH = 720;
inline constexpr int DEFAULT_WINDOW_HEIGHT = 960;
inline constexpr int MIN_WINDOW_SIZE = 200;
inline constexpr int MAX_WINDOW_WIDTH = 3840;
inline constexpr int MAX_WINDOW_HEIGHT = 2160;
inline constexpr double DEFAULT_GRAVITY_Y = -1.0;
inline constexpr double DEFAULT_PHYSICS_SPEED = 1.0;
inline constexpr double MIN_PHYSICS_SPEED = 0.1;
inline constexpr double MAX_PHYSICS_SPEED = 3.0;
inline constexpr double MIN_SCALE_FACTOR = 0.05;
inline constexpr double MAX_SCALE_FACTOR = 10.0;

/** 2D affine model placement inside the transparent stage viewport. */
struct TransformState {
  double scale = 1.0;
  double offsetX = 0.0;
  double offsetY = 0.0;
};

/** Stage physics and background presentation parameters. */
struct StageState {
  double windX = 0.0;
  double windY = 0.0;
  double gravityX = 0.0;
  double gravityY = DEFAULT_GRAVITY_Y;
  double physicsSpeed = DEFAULT_PHYSICS_SPEED;
  std::string bgMode = "transparent";
  std::string bgColor = "#000000";
  double bgAlpha = 0.0;
  std::string bgImage;
  bool isFpsOverlayEnabled = false;
};

/** Frameless transparent window properties negotiated with the OS compositor. */
struct WindowState {
  int width = DEFAULT_WINDOW_WIDTH;
  int height = DEFAULT_WINDOW_HEIGHT;
  int posX = 0;
  int posY = 0;
  bool isTransparent = true;
  bool isAlwaysOnTop = true;
  bool isClickThrough = false;
  bool isLocked = false;
};

/** Lightweight subtitle overlay rendered above the avatar window. */
struct DisplayOverlayState {
  std::string text;
  std::string style = "default";
  std::string emotion;
  std::uint64_t durationMs = 0;
};

/** Asynchronous backend callbacks forwarded to outbound JSON-RPC 2.0 notifications. */
struct RenderBackendCallbacks {
  std::function<void(int posX, int posY, int width, int height)> onWindowMoved;
  std::function<void(const StageState& stage, const TransformState& transform)> onStageChanged;
  std::function<void(std::string_view code, std::string_view message, bool isFatal)> onError;
};

/**
 * Abstract Live2D graphics rendering backend interface.
 * Defaults to StubRenderBackend (zero proprietary Cubism SDK dependency); when built with
 * -DCUBISM_SDK_PATH=<path>, platform D3D11/Metal/OpenGL3.3 Cubism backends plug in here.
 */
class IRenderBackend {
 public:
  virtual ~IRenderBackend() = default;

  /** Returns the canonical render backend identifier advertised in system.hello. */
  virtual std::string getBackendName() const = 0;

  /** Returns platform capability flags advertised in system.hello features[]. */
  virtual std::vector<std::string> getCapabilities() const = 0;

  /** Registers outbound callbacks for user-driven window drags, stage edits, and async errors. */
  virtual void setCallbacks(RenderBackendCallbacks callbacks) = 0;

  /** Starts the render backend lifecycle (returns empty string on success). */
  virtual std::string start() = 0;

  /** Stops rendering and releases graphics resources cleanly. */
  virtual void stop() = 0;

  /** Activates a fully validated Live2D model package on the renderer. */
  virtual std::string loadModel(const ValidatedModelPackage& package) = 0;

  /** Switches active expression by name, or resets to default when nullopt. */
  virtual void applyExpression(std::optional<std::string_view> expressionName) = 0;

  /** Triggers a validated motion clip by resolved name. */
  virtual void triggerMotion(std::string_view motionName) = 0;

  /** Updates real-time mouth openness parameter in [0, 1] from 30 Hz lip-sync frames. */
  virtual void setMouthOpenY(float mouthOpenY) noexcept = 0;

  /** Applies updated scale/offset transform to the rendered model. */
  virtual void applyTransform(const TransformState& transform) = 0;

  /** Applies updated physics wind/gravity and background settings. */
  virtual void applyStage(const StageState& stage) = 0;

  /** Applies frameless transparent/topmost/click-through window attributes. */
  virtual void applyWindow(const WindowState& window) = 0;

  /** Updates the subtitle display overlay state. */
  virtual void showDisplay(const DisplayOverlayState& display) = 0;

  /** Returns the current measured or nominal frame rate (FPS). */
  virtual double getCurrentFps() const noexcept = 0;

  /** Returns the latest mouthOpenY value stored by the backend. */
  virtual float getCurrentMouthOpenY() const noexcept = 0;

  /** Returns cumulative lip-sync update count for telemetry and testing. */
  virtual std::uint64_t getLipSyncUpdateCount() const noexcept = 0;
};

#ifdef _WIN32
/**
 * Creates the Windows frameless DirectComposition + D3D11 transparent desktop render backend.
 *
 * @return Owned Win32 D3D11 render backend instance.
 */
std::unique_ptr<IRenderBackend> createWin32D3d11RenderBackend();
#endif

/**
 * Factory creating the Live2D render backend.
 * Uses StubRenderBackend when --headless is set or on non-Windows platforms; uses
 * Win32D3d11RenderBackend on Windows desktop mode when --headless is not requested.
 *
 * @param isHeadless When true, forces the deterministic headless stub backend.
 * @return Owned render backend instance.
 */
std::unique_ptr<IRenderBackend> createRenderBackend(bool isHeadless);

}  // namespace elysia::live2d
