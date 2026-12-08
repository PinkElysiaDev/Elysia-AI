#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <span>
#include <string>

namespace elysia::live2d {

/** Parsed dimensions and detected format of a validated texture image header. */
struct ImageDimensions {
  std::uint32_t width = 0;
  std::uint32_t height = 0;
  std::string format;
};

/** Result of parsing a PNG or JPEG image header for dimension bounds checking. */
struct ImageHeaderResult {
  std::optional<ImageDimensions> dimensions;
  std::string errorMessage;

  /** Returns true iff valid non-zero PNG or JPEG dimensions were parsed. */
  bool hasDimensions() const noexcept { return dimensions.has_value(); }
};

/**
 * Parses image width and height strictly from raw PNG or JPEG header bytes.
 * Rejects forged signatures, truncated chunks, invalid segment lengths, and zero dimensions.
 *
 * @param bytes Prefix or full binary contents of a texture image.
 * @return Parsed dimensions on success, or descriptive rejection message.
 */
ImageHeaderResult parseImageHeaderBytes(std::span<const std::uint8_t> bytes);

/**
 * Inspects a texture file on disk to validate its PNG or JPEG header and extract dimensions
 * without loading full uncompressed pixel data into memory.
 *
 * @param filePath Canonical path to a regular image file.
 * @return Parsed dimensions on success, or descriptive rejection message.
 */
ImageHeaderResult inspectImageHeaderFile(const std::filesystem::path& filePath);

}  // namespace elysia::live2d
