#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::live2d {

/** Hard untrusted model resource limits per 63-plugin-live2d.md §3.2. */
inline constexpr std::size_t MAX_MODEL3_JSON_BYTES = 1 * 1024 * 1024;
inline constexpr std::size_t MAX_MOC3_BYTES = 128 * 1024 * 1024;
inline constexpr std::size_t MAX_TEXTURE_COUNT = 16;
inline constexpr std::size_t MAX_TEXTURE_FILE_BYTES = 64 * 1024 * 1024;
inline constexpr std::uint32_t MAX_TEXTURE_EDGE_PX = 8192;
inline constexpr std::uint64_t MAX_TOTAL_TEXTURE_PIXELS = 64'000'000ULL;
inline constexpr std::size_t MAX_MOTION_COUNT = 256;
inline constexpr std::size_t MAX_EXPRESSION_COUNT = 128;
inline constexpr std::size_t MAX_SCAN_DEPTH = 16;
inline constexpr std::size_t MAX_EXTRA_JSON_BYTES = 1 * 1024 * 1024;

/** Classification of fatal model validation failures. */
enum class ValidationErrorKind {
  None,
  PathEscape,
  ResourceLimit,
  InvalidModel,
};

/** Validated expression entry belonging to a loaded Live2D model package. */
struct ValidatedExpression {
  std::string name;
  std::filesystem::path canonicalPath;
};

/** Validated motion entry belonging to a loaded Live2D model package. */
struct ValidatedMotion {
  std::string name;
  std::string group;
  std::size_t index = 0;
  std::filesystem::path canonicalPath;
};

/** Validated texture asset metadata including parsed PNG/JPEG dimensions. */
struct ValidatedTexture {
  std::filesystem::path canonicalPath;
  std::uint32_t width = 0;
  std::uint32_t height = 0;
};

/** Fully validated untrusted Live2D model package ready for rendering. */
struct ValidatedModelPackage {
  std::string relativeModelPath;
  std::filesystem::path canonicalModelRoot;
  std::filesystem::path canonicalModel3Path;
  std::filesystem::path canonicalMoc3Path;
  std::vector<ValidatedTexture> textures;
  std::vector<ValidatedExpression> expressions;
  std::vector<ValidatedMotion> motions;
  std::uint64_t totalTexturePixels = 0;
  std::vector<std::string> diagnostics;
};

/** Outcome of validating a third-party .model3.json package. */
struct ModelValidationResult {
  ValidationErrorKind errorKind = ValidationErrorKind::None;
  std::string errorMessage;
  std::optional<ValidatedModelPackage> package;

  /** Returns true iff the model passed all fatal security and resource checks. */
  bool isOk() const noexcept {
    return errorKind == ValidationErrorKind::None && package.has_value();
  }
};

/** Outcome of validating a single extra expression/motion or stage background file. */
struct ControlledAssetResult {
  ValidationErrorKind errorKind = ValidationErrorKind::None;
  std::string errorMessage;
  std::optional<std::filesystem::path> canonicalPath;

  /** Returns true iff the asset resolved safely within the allowed root. */
  bool isOk() const noexcept {
    return errorKind == ValidationErrorKind::None && canonicalPath.has_value();
  }
};

/**
 * Validates an untrusted .model3.json package inside modelsRootDir:
 * - Confines manifest and all referenced files via kernel canonical paths (blocks '..' and
 *   NTFS Junction / symlink escapes);
 * - Enforces all hard byte, count, edge, and total-pixel resource caps;
 * - Separates fatal errors from tolerable optional-asset diagnostics.
 *
 * @param modelsRootDir Whitelisted models directory root.
 * @param relativeModelPath Relative path to a .model3.json file under modelsRootDir.
 * @return ValidatedModelPackage on success, or fatal error classification and message.
 */
ModelValidationResult validateModelPackage(const std::filesystem::path& modelsRootDir,
                                           std::string_view relativeModelPath);

/**
 * Validates a relative extra resource JSON file (.exp3.json / .motion3.json) strictly inside
 * the active model's canonical root directory.
 *
 * @param canonicalModelRoot Canonical root directory of the currently loaded model.
 * @param relativeAssetPath Relative path to the extra JSON file.
 * @return Validated canonical path or fatal rejection error.
 */
ControlledAssetResult validateExtraModelAsset(const std::filesystem::path& canonicalModelRoot,
                                              std::string_view relativeAssetPath);

/**
 * Validates a stage background image path strictly inside stageBgRootDir,
 * verifying PNG/JPEG header integrity and edge/pixel limits.
 *
 * @param stageBgRootDir Whitelisted stage background image directory.
 * @param relativeImagePath Relative image path inside stageBgRootDir.
 * @return Validated canonical path or fatal rejection error.
 */
ControlledAssetResult validateStageBackgroundImage(const std::filesystem::path& stageBgRootDir,
                                                   std::string_view relativeImagePath);

/**
 * Scans modelsRootDir for *.model3.json files up to MAX_SCAN_DEPTH while skipping any
 * symlink/junction targets escaping modelsRootDir.
 *
 * @param modelsRootDir Whitelisted models root directory.
 * @return Sorted list of POSIX-normalized relative model paths.
 */
std::vector<std::string> scanModelsDirectory(const std::filesystem::path& modelsRootDir);

}  // namespace elysia::live2d
