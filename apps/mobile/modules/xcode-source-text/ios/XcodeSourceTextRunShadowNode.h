#pragma once

#include <react/renderer/components/XcodeSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/XcodeSourceTextSpec/Props.h>
#include <react/renderer/components/XcodeSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char XcodeSourceTextRunComponentName[];

using XcodeSourceTextRunShadowNode =
    ConcreteViewShadowNode<XcodeSourceTextRunComponentName, XcodeSourceTextRunProps,
                           XcodeSourceTextRunEventEmitter, XcodeSourceTextRunState>;
} // namespace facebook::react
