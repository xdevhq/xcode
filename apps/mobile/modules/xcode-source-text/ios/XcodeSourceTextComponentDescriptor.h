#pragma once

#include "XcodeSourceTextShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorHarnessRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using XcodeSourceTextComponentDescriptor =
    ConcreteComponentDescriptor<XcodeSourceTextShadowNode>;

void XcodeSourceTextSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorHarnessRegistry> registry);
} // namespace facebook::react
