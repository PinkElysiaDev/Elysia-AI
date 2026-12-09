#include "elysia/live2d/render_backend.hpp"

#include <algorithm>
#include <atomic>
#include <mutex>

namespace elysia::live2d {

namespace {

class StubRenderBackend final : public IRenderBackend {
 public:
  std::string getBackendName() const override { return "stub-headless"; }

  std::vector<std::string> getCapabilities() const override { return {"headless-stub"}; }

  void setCallbacks(RenderBackendCallbacks callbacks) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    callbacks_ = std::move(callbacks);
  }

  std::string start() override {
    isRunning_.store(true, std::memory_order_release);
    return {};
  }

  void stop() override {
    isRunning_.store(false, std::memory_order_release);
    isModelLoaded_.store(false, std::memory_order_release);
  }

  std::string loadModel(const ValidatedModelPackage& /*package*/) override {
    isModelLoaded_.store(true, std::memory_order_release);
    return {};
  }

  void applyExpression(std::optional<std::string_view> expressionName) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    activeExpression_ = expressionName.has_value() ? std::optional<std::string>(*expressionName)
                                                   : std::nullopt;
  }

  void triggerMotion(std::string_view motionName) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    activeMotion_ = std::string(motionName);
  }

  void setMouthOpenY(float mouthOpenY) noexcept override {
    const float clamped = std::clamp(mouthOpenY, 0.0f, 1.0f);
    mouthOpenY_.store(clamped, std::memory_order_release);
    lipSyncUpdateCount_.fetch_add(1, std::memory_order_relaxed);
  }

  void applyTransform(const TransformState& transform) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    transform_ = transform;
  }

  void applyStage(const StageState& stage) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    stage_ = stage;
  }

  void applyWindow(const WindowState& window) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    window_ = window;
  }

  void showDisplay(const DisplayOverlayState& display) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    display_ = display;
  }

  double getCurrentFps() const noexcept override { return 0.0; }

  float getCurrentMouthOpenY() const noexcept override {
    return mouthOpenY_.load(std::memory_order_acquire);
  }

  std::uint64_t getLipSyncUpdateCount() const noexcept override {
    return lipSyncUpdateCount_.load(std::memory_order_acquire);
  }

 private:
  std::atomic<bool> isRunning_{false};
  std::atomic<bool> isModelLoaded_{false};
  std::atomic<float> mouthOpenY_{0.0f};
  std::atomic<std::uint64_t> lipSyncUpdateCount_{0};
  mutable std::mutex stateMutex_;
  RenderBackendCallbacks callbacks_;
  std::optional<std::string> activeExpression_;
  std::string activeMotion_;
  TransformState transform_;
  StageState stage_;
  WindowState window_;
  DisplayOverlayState display_;
};

}  // namespace

std::unique_ptr<IRenderBackend> createRenderBackend(bool isHeadless) {
#ifdef _WIN32
  if (!isHeadless) {
    return createWin32D3d11RenderBackend();
  }
#else
  (void)isHeadless;
#endif
  return std::make_unique<StubRenderBackend>();
}

}  // namespace elysia::live2d
