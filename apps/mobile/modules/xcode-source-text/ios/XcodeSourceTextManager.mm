#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface XcodeSourceTextManager : RCTViewManager
@end

@implementation XcodeSourceTextManager

RCT_EXPORT_MODULE(XcodeSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface XcodeSourceTextRunManager : RCTViewManager
@end

@implementation XcodeSourceTextRunManager

RCT_EXPORT_MODULE(XcodeSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
