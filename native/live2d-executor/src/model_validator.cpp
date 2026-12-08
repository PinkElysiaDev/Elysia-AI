#include "elysia/live2d/model_validator.hpp"

#include "elysia/common/json.hpp"
#include "elysia/live2d/image_header.hpp"

#include <algorithm>
#include <cctype>
#include <cwctype>
#include <fstream>
#include <set>
#include <system_error>

#ifdef _WIN32
#include <windows.h>
#endif

namespace elysia::live2d {

namespace {

constexpr std::string_view MODEL3_EXTENSION = ".model3.json";
constexpr std::size_t DRIVE_PREFIX_MIN_LEN = 2;

#ifdef _WIN32
constexpr std::wstring_view WIN32_EXTENDED_PREFIX = L"\\\\?\\";
constexpr std::wstring_view WIN32_UNC_EXTENDED_PREFIX = L"\\\\?\\UNC\\";
#endif

bool isAsciiCaseInsensitiveEqual(std::string_view left, std::string_view right) noexcept {
  if (left.size() != right.size()) {
    return false;
  }
  for (std::size_t idx = 0; idx < left.size(); ++idx) {
    const auto lhs = static_cast<char>(std::tolower(static_cast<unsigned char>(left[idx])));
    const auto rhs = static_cast<char>(std::tolower(static_cast<unsigned char>(right[idx])));
    if (lhs != rhs) {
      return false;
    }
  }
  return true;
}

bool hasSuffixCaseInsensitive(std::string_view text, std::string_view suffix) noexcept {
  if (text.size() < suffix.size()) {
    return false;
  }
  return isAsciiCaseInsensitiveEqual(text.substr(text.size() - suffix.size()), suffix);
}

bool isSafeRelativePathLexically(std::string_view rawPath, std::string& errorOut) {
  if (rawPath.empty()) {
    errorOut = "Relative asset path must not be empty";
    return false;
  }
  if (rawPath.front() == '/' || rawPath.front() == '\\') {
    errorOut = "Absolute paths are forbidden in Live2D model references";
    return false;
  }
  if (rawPath.size() >= DRIVE_PREFIX_MIN_LEN &&
      std::isalpha(static_cast<unsigned char>(rawPath[0])) != 0 && rawPath[1] == ':') {
    errorOut = "Windows drive-prefixed paths are forbidden in Live2D model references";
    return false;
  }

  std::size_t start = 0;
  while (start < rawPath.size()) {
    const std::size_t end = rawPath.find_first_of("/\\", start);
    const std::size_t len = end == std::string_view::npos ? (rawPath.size() - start) : (end - start);
    const std::string_view segment = rawPath.substr(start, len);
    if (segment == ".." || segment.find('\0') != std::string_view::npos ||
        segment.find(':') != std::string_view::npos) {
      errorOut = "Path traversal or unsafe segment forbidden in Live2D reference";
      return false;
    }
    if (end == std::string_view::npos) {
      break;
    }
    start = end + 1;
  }
  return true;
}

enum class OsResolveStatus {
  Ok,
  NotFound,
  WrongKind,
  ForbiddenUnc,
};

struct OsCanonicalResult {
  OsResolveStatus status = OsResolveStatus::NotFound;
  std::filesystem::path canonicalPath;
};

#ifdef _WIN32
struct ScopedWin32Handle {
  HANDLE nativeHandle = INVALID_HANDLE_VALUE;

  ~ScopedWin32Handle() {
    if (nativeHandle != INVALID_HANDLE_VALUE) {
      CloseHandle(nativeHandle);
    }
  }
};

bool hasWidePrefixCaseInsensitive(std::wstring_view text, std::wstring_view prefix) noexcept {
  if (text.size() < prefix.size()) {
    return false;
  }
  for (std::size_t idx = 0; idx < prefix.size(); ++idx) {
    const auto lhs = static_cast<wchar_t>(std::towlower(text[idx]));
    const auto rhs = static_cast<wchar_t>(std::towlower(prefix[idx]));
    if (lhs != rhs) {
      return false;
    }
  }
  return true;
}

bool isDanglingReparseOrSymlink(const std::filesystem::path& candidatePath) {
  const DWORD attrs = GetFileAttributesW(candidatePath.wstring().c_str());
  return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
}

OsCanonicalResult resolveCanonicalOsPath(const std::filesystem::path& inputPath,
                                         bool shouldRequireRegularFile) {
  const std::wstring wideInput = inputPath.wstring();
  ScopedWin32Handle guard{CreateFileW(
      wideInput.c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr)};
  if (guard.nativeHandle == INVALID_HANDLE_VALUE) {
    return {OsResolveStatus::NotFound, {}};
  }

  BY_HANDLE_FILE_INFORMATION metadata{};
  if (GetFileInformationByHandle(guard.nativeHandle, &metadata) == 0 ||
      GetFileType(guard.nativeHandle) != FILE_TYPE_DISK) {
    return {OsResolveStatus::WrongKind, {}};
  }
  const bool isDirectory = (metadata.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
  if ((shouldRequireRegularFile && isDirectory) || (!shouldRequireRegularFile && !isDirectory)) {
    return {OsResolveStatus::WrongKind, {}};
  }

  const DWORD required = GetFinalPathNameByHandleW(
      guard.nativeHandle, nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (required == 0) {
    return {OsResolveStatus::WrongKind, {}};
  }
  std::wstring finalBuffer(required, L'\0');
  const DWORD written = GetFinalPathNameByHandleW(
      guard.nativeHandle, finalBuffer.data(), required, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (written == 0 || written >= required) {
    return {OsResolveStatus::WrongKind, {}};
  }
  finalBuffer.resize(written);

  if (hasWidePrefixCaseInsensitive(finalBuffer, WIN32_UNC_EXTENDED_PREFIX)) {
    return {OsResolveStatus::ForbiddenUnc, {}};
  }
  if (finalBuffer.starts_with(WIN32_EXTENDED_PREFIX)) {
    finalBuffer.erase(0, WIN32_EXTENDED_PREFIX.size());
  }
  return {OsResolveStatus::Ok, std::filesystem::path(finalBuffer)};
}
#else
bool isDanglingReparseOrSymlink(const std::filesystem::path& candidatePath) {
  std::error_code ec;
  const auto status = std::filesystem::symlink_status(candidatePath, ec);
  return !ec && std::filesystem::is_symlink(status);
}

OsCanonicalResult resolveCanonicalOsPath(const std::filesystem::path& inputPath,
                                         bool shouldRequireRegularFile) {
  std::error_code ec;
  const std::filesystem::path canonicalPath = std::filesystem::canonical(inputPath, ec);
  if (ec) {
    return {OsResolveStatus::NotFound, {}};
  }
  const bool isRegular = std::filesystem::is_regular_file(canonicalPath, ec);
  const bool isDir = std::filesystem::is_directory(canonicalPath, ec);
  if ((shouldRequireRegularFile && !isRegular) || (!shouldRequireRegularFile && !isDir)) {
    return {OsResolveStatus::WrongKind, {}};
  }
  return {OsResolveStatus::Ok, canonicalPath};
}
#endif

bool isComponentEqual(const std::filesystem::path& lhs, const std::filesystem::path& rhs) {
#ifdef _WIN32
  const auto leftUtf8 = lhs.u8string();
  const auto rightUtf8 = rhs.u8string();
  const std::string_view leftView(reinterpret_cast<const char*>(leftUtf8.data()), leftUtf8.size());
  const std::string_view rightView(reinterpret_cast<const char*>(rightUtf8.data()),
                                   rightUtf8.size());
  return isAsciiCaseInsensitiveEqual(leftView, rightView);
#else
  return lhs == rhs;
#endif
}

bool isPathInsideOrEqualRoot(const std::filesystem::path& canonicalTarget,
                             const std::filesystem::path& canonicalRoot,
                             bool shouldAllowEqual) {
  auto rootIt = canonicalRoot.begin();
  auto targetIt = canonicalTarget.begin();
  while (rootIt != canonicalRoot.end()) {
    if (targetIt == canonicalTarget.end() || !isComponentEqual(*rootIt, *targetIt)) {
      return false;
    }
    ++rootIt;
    ++targetIt;
  }
  return shouldAllowEqual || targetIt != canonicalTarget.end();
}

bool isDeepestExistingAncestorConfined(const std::filesystem::path& candidatePath,
                                       const std::filesystem::path& canonicalRoot) {
  if (isDanglingReparseOrSymlink(candidatePath)) {
    return false;
  }
  std::filesystem::path probe = candidatePath.parent_path();
  while (!probe.empty()) {
    const auto resolved = resolveCanonicalOsPath(probe, false);
    if (resolved.status == OsResolveStatus::ForbiddenUnc) {
      return false;
    }
    if (resolved.status == OsResolveStatus::Ok) {
      return isPathInsideOrEqualRoot(resolved.canonicalPath, canonicalRoot, true);
    }
    if (isDanglingReparseOrSymlink(probe)) {
      return false;
    }
    const std::filesystem::path parent = probe.parent_path();
    if (parent == probe) {
      break;
    }
    probe = parent;
  }
  return false;
}

ControlledAssetResult resolveConfinedFile(const std::filesystem::path& canonicalRoot,
                                          std::string_view relativePath) {
  std::string lexicalError;
  if (!isSafeRelativePathLexically(relativePath, lexicalError)) {
    return {ValidationErrorKind::PathEscape, std::move(lexicalError), std::nullopt};
  }

  const std::filesystem::path relFsPath(std::u8string(relativePath.begin(), relativePath.end()));
  const std::filesystem::path candidate = canonicalRoot / relFsPath;
  const auto resolved = resolveCanonicalOsPath(candidate, true);
  if (resolved.status == OsResolveStatus::ForbiddenUnc) {
    return {ValidationErrorKind::PathEscape, "UNC symlink/junction target is forbidden",
            std::nullopt};
  }
  if (resolved.status == OsResolveStatus::NotFound) {
    if (!isDeepestExistingAncestorConfined(candidate, canonicalRoot)) {
      return {ValidationErrorKind::PathEscape,
              "Symlink or junction directory escapes allowed root", std::nullopt};
    }
    return {ValidationErrorKind::InvalidModel,
            "Referenced file does not exist: " + std::string(relativePath), std::nullopt};
  }
  if (resolved.status != OsResolveStatus::Ok) {
    return {ValidationErrorKind::InvalidModel,
            "Referenced path is not a regular file: " + std::string(relativePath), std::nullopt};
  }
  if (!isPathInsideOrEqualRoot(resolved.canonicalPath, canonicalRoot, false)) {
    return {ValidationErrorKind::PathEscape,
            "Resolved canonical path escapes allowed directory: " + std::string(relativePath),
            std::nullopt};
  }
  return {ValidationErrorKind::None, {}, resolved.canonicalPath};
}

std::optional<std::string> readBoundedTextFile(const std::filesystem::path& filePath,
                                               std::size_t maxBytes,
                                               ValidationErrorKind& errorKindOut,
                                               std::string& errorOut) {
  std::error_code ec;
  const std::uintmax_t fileSize = std::filesystem::file_size(filePath, ec);
  if (ec || fileSize == 0) {
    errorKindOut = ValidationErrorKind::InvalidModel;
    errorOut = "Manifest or resource JSON file is empty or unreadable";
    return std::nullopt;
  }
  if (fileSize > maxBytes) {
    errorKindOut = ValidationErrorKind::ResourceLimit;
    errorOut = "JSON file exceeds hard byte limit";
    return std::nullopt;
  }
  std::ifstream stream(filePath, std::ios::binary);
  if (!stream.is_open()) {
    errorKindOut = ValidationErrorKind::InvalidModel;
    errorOut = "Failed to open JSON file";
    return std::nullopt;
  }
  std::string content(static_cast<std::size_t>(fileSize), '\0');
  stream.read(content.data(), static_cast<std::streamsize>(content.size()));
  if (!stream || static_cast<std::size_t>(stream.gcount()) != content.size()) {
    errorKindOut = ValidationErrorKind::InvalidModel;
    errorOut = "Failed while reading JSON file contents";
    return std::nullopt;
  }
  return content;
}

ValidationErrorKind validateMocAsset(const common::JsonValue& fileRefs,
                                     ValidatedModelPackage& pkgOut,
                                     std::string& errorOut) {
  const auto* mocField = fileRefs.findField("Moc");
  const auto mocRel = mocField != nullptr ? mocField->asString() : std::nullopt;
  if (!mocRel.has_value() || mocRel->empty()) {
    errorOut = "model3.json missing required FileReferences.Moc";
    return ValidationErrorKind::InvalidModel;
  }

  const auto resolved = resolveConfinedFile(pkgOut.canonicalModelRoot, *mocRel);
  if (!resolved.isOk()) {
    errorOut = resolved.errorMessage;
    return resolved.errorKind;
  }

  std::error_code ec;
  const std::uintmax_t mocSize = std::filesystem::file_size(*resolved.canonicalPath, ec);
  if (ec || mocSize == 0) {
    errorOut = "Referenced .moc3 file is empty or unreadable";
    return ValidationErrorKind::InvalidModel;
  }
  if (mocSize > MAX_MOC3_BYTES) {
    errorOut = "Referenced .moc3 file exceeds 128 MiB hard limit";
    return ValidationErrorKind::ResourceLimit;
  }
  pkgOut.canonicalMoc3Path = *resolved.canonicalPath;
  return ValidationErrorKind::None;
}

ValidationErrorKind validateSingleTextureAsset(std::string_view texRel,
                                               ValidatedModelPackage& pkgOut,
                                               std::string& errorOut) {
  const auto resolved = resolveConfinedFile(pkgOut.canonicalModelRoot, texRel);
  if (!resolved.isOk()) {
    errorOut = resolved.errorMessage;
    return resolved.errorKind;
  }

  std::error_code ec;
  const std::uintmax_t texBytes = std::filesystem::file_size(*resolved.canonicalPath, ec);
  if (ec || texBytes == 0) {
    errorOut = "Texture file is empty or unreadable: " + std::string(texRel);
    return ValidationErrorKind::InvalidModel;
  }
  if (texBytes > MAX_TEXTURE_FILE_BYTES) {
    errorOut = "Texture file exceeds 64 MiB hard limit: " + std::string(texRel);
    return ValidationErrorKind::ResourceLimit;
  }

  const auto header = inspectImageHeaderFile(*resolved.canonicalPath);
  if (!header.hasDimensions()) {
    errorOut = "Invalid texture image '" + std::string(texRel) + "': " + header.errorMessage;
    return ValidationErrorKind::InvalidModel;
  }
  const auto& dims = *header.dimensions;
  if (dims.width > MAX_TEXTURE_EDGE_PX || dims.height > MAX_TEXTURE_EDGE_PX) {
    errorOut = "Texture dimensions exceed 8192px edge limit: " + std::string(texRel);
    return ValidationErrorKind::ResourceLimit;
  }

  pkgOut.totalTexturePixels +=
      static_cast<std::uint64_t>(dims.width) * static_cast<std::uint64_t>(dims.height);
  if (pkgOut.totalTexturePixels > MAX_TOTAL_TEXTURE_PIXELS) {
    errorOut = "Cumulative texture pixel count exceeds 64,000,000 limit";
    return ValidationErrorKind::ResourceLimit;
  }
  pkgOut.textures.push_back(ValidatedTexture{*resolved.canonicalPath, dims.width, dims.height});
  return ValidationErrorKind::None;
}

ValidationErrorKind validateTextureAssets(const common::JsonValue& fileRefs,
                                          ValidatedModelPackage& pkgOut,
                                          std::string& errorOut) {
  const auto* texField = fileRefs.findField("Textures");
  const auto* texArray = texField != nullptr ? texField->asArray() : nullptr;
  if (texArray == nullptr || texArray->empty()) {
    errorOut = "model3.json missing required non-empty FileReferences.Textures array";
    return ValidationErrorKind::InvalidModel;
  }
  if (texArray->size() > MAX_TEXTURE_COUNT) {
    errorOut = "Texture count exceeds maximum limit of 16";
    return ValidationErrorKind::ResourceLimit;
  }

  for (const auto& entry : *texArray) {
    const auto texRel = entry.asString();
    if (!texRel.has_value() || texRel->empty()) {
      errorOut = "Texture entry in FileReferences.Textures must be a non-empty string";
      return ValidationErrorKind::InvalidModel;
    }
    const auto status = validateSingleTextureAsset(*texRel, pkgOut, errorOut);
    if (status != ValidationErrorKind::None) {
      return status;
    }
  }
  return ValidationErrorKind::None;
}

ValidationErrorKind validateExpressions(const common::JsonValue& fileRefs,
                                        ValidatedModelPackage& pkgOut,
                                        std::string& errorOut) {
  const auto* exprField = fileRefs.findField("Expressions");
  if (exprField == nullptr) {
    return ValidationErrorKind::None;
  }
  const auto* exprArray = exprField->asArray();
  if (exprArray == nullptr) {
    pkgOut.diagnostics.emplace_back("Malformed FileReferences.Expressions (expected array)");
    return ValidationErrorKind::None;
  }
  if (exprArray->size() > MAX_EXPRESSION_COUNT) {
    errorOut = "Expression count exceeds maximum limit of 128";
    return ValidationErrorKind::ResourceLimit;
  }

  for (const auto& item : *exprArray) {
    const auto* nameField = item.findField("Name");
    const auto* fileField = item.findField("File");
    const auto name = nameField != nullptr ? nameField->asString() : std::nullopt;
    const auto fileRel = fileField != nullptr ? fileField->asString() : std::nullopt;
    if (!name.has_value() || name->empty() || !fileRel.has_value() || fileRel->empty()) {
      pkgOut.diagnostics.emplace_back("Skipped expression entry missing Name or File");
      continue;
    }
    const auto resolved = resolveConfinedFile(pkgOut.canonicalModelRoot, *fileRel);
    if (resolved.errorKind == ValidationErrorKind::PathEscape) {
      errorOut = resolved.errorMessage;
      return ValidationErrorKind::PathEscape;
    }
    if (!resolved.isOk()) {
      pkgOut.diagnostics.push_back("Missing optional expression '" + std::string(*name) +
                                   "': " + std::string(*fileRel));
      continue;
    }
    pkgOut.expressions.push_back(
        ValidatedExpression{std::string(*name), *resolved.canonicalPath});
  }
  return ValidationErrorKind::None;
}

ValidationErrorKind validateSingleMotionGroup(std::string_view groupName,
                                              const common::JsonArray& entries,
                                              std::size_t& totalMotionCount,
                                              ValidatedModelPackage& pkgOut,
                                              std::string& errorOut) {
  for (std::size_t idx = 0; idx < entries.size(); ++idx) {
    if (++totalMotionCount > MAX_MOTION_COUNT) {
      errorOut = "Motion count exceeds maximum limit of 256";
      return ValidationErrorKind::ResourceLimit;
    }
    const auto* fileField = entries[idx].findField("File");
    const auto fileRel = fileField != nullptr ? fileField->asString() : std::nullopt;
    if (!fileRel.has_value() || fileRel->empty()) {
      pkgOut.diagnostics.push_back("Skipped motion entry without File in group '" +
                                   std::string(groupName) + "'");
      continue;
    }

    const auto resolved = resolveConfinedFile(pkgOut.canonicalModelRoot, *fileRel);
    if (resolved.errorKind == ValidationErrorKind::PathEscape) {
      errorOut = resolved.errorMessage;
      return ValidationErrorKind::PathEscape;
    }
    if (!resolved.isOk()) {
      pkgOut.diagnostics.push_back("Missing optional motion '" + std::string(groupName) + "/" +
                                   std::to_string(idx) + "': " + std::string(*fileRel));
      continue;
    }
    const auto* nameField = entries[idx].findField("Name");
    const auto explicitName = nameField != nullptr ? nameField->asString() : std::nullopt;
    const std::string resolvedName =
        (explicitName.has_value() && !explicitName->empty())
            ? std::string(*explicitName)
            : (std::string(groupName) + "/" + std::to_string(idx));
    pkgOut.motions.push_back(
        ValidatedMotion{resolvedName, std::string(groupName), idx, *resolved.canonicalPath});
  }
  return ValidationErrorKind::None;
}

ValidationErrorKind validateMotions(const common::JsonValue& fileRefs,
                                    ValidatedModelPackage& pkgOut,
                                    std::string& errorOut) {
  const auto* motionsField = fileRefs.findField("Motions");
  if (motionsField == nullptr) {
    return ValidationErrorKind::None;
  }
  const auto* groups = motionsField->asObject();
  if (groups == nullptr) {
    pkgOut.diagnostics.emplace_back("Malformed FileReferences.Motions (expected object)");
    return ValidationErrorKind::None;
  }

  std::size_t totalMotionCount = 0;
  for (const auto& [groupName, groupValue] : *groups) {
    const auto* entries = groupValue.asArray();
    if (entries == nullptr) {
      pkgOut.diagnostics.push_back("Skipped malformed motion group '" + groupName + "'");
      continue;
    }
    const auto groupStatus =
        validateSingleMotionGroup(groupName, *entries, totalMotionCount, pkgOut, errorOut);
    if (groupStatus != ValidationErrorKind::None) {
      return groupStatus;
    }
  }
  return ValidationErrorKind::None;
}

ValidationErrorKind validateOptionalRefFile(const common::JsonValue& fileRefs,
                                            std::string_view fieldKey,
                                            ValidatedModelPackage& pkgOut,
                                            std::string& errorOut) {
  const auto* field = fileRefs.findField(fieldKey);
  if (field == nullptr) {
    return ValidationErrorKind::None;
  }
  const auto relPath = field->asString();
  if (!relPath.has_value() || relPath->empty()) {
    return ValidationErrorKind::None;
  }
  const auto resolved = resolveConfinedFile(pkgOut.canonicalModelRoot, *relPath);
  if (resolved.errorKind == ValidationErrorKind::PathEscape) {
    errorOut = resolved.errorMessage;
    return ValidationErrorKind::PathEscape;
  }
  if (!resolved.isOk()) {
    pkgOut.diagnostics.push_back("Missing optional " + std::string(fieldKey) + ": " +
                                 std::string(*relPath));
  }
  return ValidationErrorKind::None;
}

void scanDirectoryRecursive(const std::filesystem::path& currentDir,
                            const std::filesystem::path& canonicalRoot,
                            std::size_t depth,
                            std::set<std::filesystem::path>& visitedCanonicalDirs,
                            std::vector<std::string>& discoveredOut) {
  if (depth > MAX_SCAN_DEPTH) {
    return;
  }
  const auto resolvedDir = resolveCanonicalOsPath(currentDir, false);
  if (resolvedDir.status != OsResolveStatus::Ok ||
      !isPathInsideOrEqualRoot(resolvedDir.canonicalPath, canonicalRoot, true)) {
    return;
  }
  if (!visitedCanonicalDirs.insert(resolvedDir.canonicalPath).second) {
    return;
  }

  std::error_code ec;
  for (const auto& entry : std::filesystem::directory_iterator(resolvedDir.canonicalPath, ec)) {
    if (ec) {
      break;
    }
    const auto entryPath = entry.path();
    const auto dirCheck = resolveCanonicalOsPath(entryPath, false);
    if (dirCheck.status == OsResolveStatus::Ok) {
      scanDirectoryRecursive(entryPath, canonicalRoot, depth + 1, visitedCanonicalDirs,
                             discoveredOut);
      continue;
    }
    const auto fileName = entryPath.filename().u8string();
    const std::string_view fileNameView(reinterpret_cast<const char*>(fileName.data()),
                                        fileName.size());
    if (!hasSuffixCaseInsensitive(fileNameView, MODEL3_EXTENSION)) {
      continue;
    }
    const auto fileCheck = resolveCanonicalOsPath(entryPath, true);
    if (fileCheck.status != OsResolveStatus::Ok ||
        !isPathInsideOrEqualRoot(fileCheck.canonicalPath, canonicalRoot, false)) {
      continue;
    }
    const std::filesystem::path relPath =
        std::filesystem::relative(fileCheck.canonicalPath, canonicalRoot, ec);
    if (!ec) {
      const auto relUtf8 = relPath.generic_u8string();
      discoveredOut.emplace_back(reinterpret_cast<const char*>(relUtf8.data()), relUtf8.size());
    }
  }
}

ValidationErrorKind validateAllPackageReferences(const common::JsonValue& fileRefs,
                                                 ValidatedModelPackage& pkgOut,
                                                 std::string& errorOut) {
  if (const auto status = validateMocAsset(fileRefs, pkgOut, errorOut);
      status != ValidationErrorKind::None) {
    return status;
  }
  if (const auto status = validateTextureAssets(fileRefs, pkgOut, errorOut);
      status != ValidationErrorKind::None) {
    return status;
  }
  if (const auto status = validateExpressions(fileRefs, pkgOut, errorOut);
      status != ValidationErrorKind::None) {
    return status;
  }
  if (const auto status = validateMotions(fileRefs, pkgOut, errorOut);
      status != ValidationErrorKind::None) {
    return status;
  }
  for (const std::string_view optionalKey : {"Physics", "Pose"}) {
    if (const auto status = validateOptionalRefFile(fileRefs, optionalKey, pkgOut, errorOut);
        status != ValidationErrorKind::None) {
      return status;
    }
  }
  return ValidationErrorKind::None;
}

}  // namespace

ModelValidationResult validateModelPackage(const std::filesystem::path& modelsRootDir,
                                           std::string_view relativeModelPath) {
  if (modelsRootDir.empty()) {
    return {ValidationErrorKind::PathEscape, "No --models-dir whitelist root is configured",
            std::nullopt};
  }
  const auto canonicalRootRes = resolveCanonicalOsPath(modelsRootDir, false);
  if (canonicalRootRes.status != OsResolveStatus::Ok) {
    return {ValidationErrorKind::PathEscape, "Configured models directory does not exist",
            std::nullopt};
  }
  if (!hasSuffixCaseInsensitive(relativeModelPath, MODEL3_EXTENSION)) {
    return {ValidationErrorKind::InvalidModel, "Model path must end with .model3.json",
            std::nullopt};
  }

  const auto manifestRes = resolveConfinedFile(canonicalRootRes.canonicalPath, relativeModelPath);
  if (!manifestRes.isOk()) {
    return {manifestRes.errorKind, manifestRes.errorMessage, std::nullopt};
  }

  ValidationErrorKind readErrorKind = ValidationErrorKind::None;
  std::string readError;
  const auto manifestText = readBoundedTextFile(*manifestRes.canonicalPath, MAX_MODEL3_JSON_BYTES,
                                                readErrorKind, readError);
  if (!manifestText.has_value()) {
    return {readErrorKind, std::move(readError), std::nullopt};
  }

  const auto parsedJson = common::parseJson(*manifestText);
  const auto* fileRefs =
      (parsedJson.hasValue() && parsedJson.value->isObject())
          ? parsedJson.value->findField("FileReferences")
          : nullptr;
  if (fileRefs == nullptr || !fileRefs->isObject()) {
    return {ValidationErrorKind::InvalidModel,
            "Invalid model3.json or missing FileReferences object", std::nullopt};
  }

  ValidatedModelPackage pkg{};
  pkg.relativeModelPath = std::string(relativeModelPath);
  pkg.canonicalModel3Path = *manifestRes.canonicalPath;
  pkg.canonicalModelRoot = manifestRes.canonicalPath->parent_path();

  std::string assetError;
  const auto status = validateAllPackageReferences(*fileRefs, pkg, assetError);
  return status == ValidationErrorKind::None
             ? ModelValidationResult{ValidationErrorKind::None, {}, std::move(pkg)}
             : ModelValidationResult{status, std::move(assetError), std::nullopt};
}

ControlledAssetResult validateExtraModelAsset(const std::filesystem::path& canonicalModelRoot,
                                              std::string_view relativeAssetPath) {
  const auto resolved = resolveConfinedFile(canonicalModelRoot, relativeAssetPath);
  if (!resolved.isOk()) {
    return resolved;
  }

  ValidationErrorKind readErrorKind = ValidationErrorKind::None;
  std::string readError;
  const auto jsonText = readBoundedTextFile(*resolved.canonicalPath, MAX_EXTRA_JSON_BYTES,
                                            readErrorKind, readError);
  if (!jsonText.has_value()) {
    return {readErrorKind, std::move(readError), std::nullopt};
  }
  const auto parsed = common::parseJson(*jsonText);
  if (!parsed.hasValue() || !parsed.value->isObject()) {
    return {ValidationErrorKind::InvalidModel, "Extra Live2D resource is not valid JSON object",
            std::nullopt};
  }
  return resolved;
}

ControlledAssetResult validateStageBackgroundImage(const std::filesystem::path& stageBgRootDir,
                                                   std::string_view relativeImagePath) {
  if (stageBgRootDir.empty()) {
    return {ValidationErrorKind::PathEscape, "No stage background whitelist directory configured",
            std::nullopt};
  }
  const auto canonicalRootRes = resolveCanonicalOsPath(stageBgRootDir, false);
  if (canonicalRootRes.status != OsResolveStatus::Ok) {
    return {ValidationErrorKind::PathEscape, "Configured stage background directory does not exist",
            std::nullopt};
  }

  const auto resolved = resolveConfinedFile(canonicalRootRes.canonicalPath, relativeImagePath);
  if (!resolved.isOk()) {
    return resolved;
  }

  std::error_code ec;
  const std::uintmax_t fileBytes = std::filesystem::file_size(*resolved.canonicalPath, ec);
  if (ec || fileBytes == 0 || fileBytes > MAX_TEXTURE_FILE_BYTES) {
    return {ValidationErrorKind::ResourceLimit,
            "Stage background image is empty or exceeds 64 MiB limit", std::nullopt};
  }
  const auto header = inspectImageHeaderFile(*resolved.canonicalPath);
  if (!header.hasDimensions()) {
    return {ValidationErrorKind::InvalidModel, header.errorMessage, std::nullopt};
  }
  const auto& dims = *header.dimensions;
  const std::uint64_t totalPixels =
      static_cast<std::uint64_t>(dims.width) * static_cast<std::uint64_t>(dims.height);
  if (dims.width > MAX_TEXTURE_EDGE_PX || dims.height > MAX_TEXTURE_EDGE_PX ||
      totalPixels > MAX_TOTAL_TEXTURE_PIXELS) {
    return {ValidationErrorKind::ResourceLimit,
            "Stage background image exceeds maximum dimensions", std::nullopt};
  }
  return resolved;
}

std::vector<std::string> scanModelsDirectory(const std::filesystem::path& modelsRootDir) {
  std::vector<std::string> discovered;
  if (modelsRootDir.empty()) {
    return discovered;
  }
  const auto canonicalRootRes = resolveCanonicalOsPath(modelsRootDir, false);
  if (canonicalRootRes.status != OsResolveStatus::Ok) {
    return discovered;
  }

  std::set<std::filesystem::path> visitedDirs;
  scanDirectoryRecursive(canonicalRootRes.canonicalPath, canonicalRootRes.canonicalPath, 0,
                         visitedDirs, discovered);
  std::sort(discovered.begin(), discovered.end());
  return discovered;
}

}  // namespace elysia::live2d
