#import "XcodeSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "XcodeSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/XcodeSourceTextSpec/Props.h>
#import <react/renderer/components/XcodeSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface XcodeSourceTextRun () <RCTXcodeSourceTextRunViewProtocol>

@end

@implementation XcodeSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      XcodeSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const XcodeSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<XcodeSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<XcodeSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> XcodeSourceTextRunCls(void) {
  return XcodeSourceTextRun.class;
}

@end
