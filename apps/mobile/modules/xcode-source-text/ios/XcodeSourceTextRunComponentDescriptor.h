#pragma once

#include "XcodeSourceTextRunShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorHarnessRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using XcodeSourceTextRunComponentDescriptor =
    ConcreteComponentDescriptor<XcodeSourceTextRunShadowNode>;

void XcodeSourceTextRunSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorHarnessRegistry> registry);
} // namespace facebook::react
