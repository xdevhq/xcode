#pragma once

#include "HybridXcodeHighlightsSpec.hpp"

namespace margelo::nitro::xcodehighlights {

class HybridXcodeHighlights : public HybridXcodeHighlightsSpec {
public:
  HybridXcodeHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::xcodehighlights
