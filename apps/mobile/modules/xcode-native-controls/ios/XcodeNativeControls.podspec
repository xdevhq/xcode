Pod::Spec.new do |s|
  s.name           = 'XcodeNativeControls'
  s.version        = '1.0.0'
  s.summary        = 'Native UIKit controls for X Code mobile.'
  s.description    = 'UIKit-backed controls that match native iOS navigation chrome.'
  s.author         = 'xcastdev'
  s.homepage       = 'https://github.com/xdevhq/xcode'
  s.platforms      = {
    :ios => '18.0',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.resource_bundles = { 'XcodeNativeControlIcons' => ['Resources/Icons/pull-request*.png', 'Resources/Icons/issue*.png', 'Resources/Icons/agent*.png'] }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
