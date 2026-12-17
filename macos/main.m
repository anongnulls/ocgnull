/* ocgnull native macOS Cocoa / WKWebView application shell.
 * Zero Electron, zero unsolicited egress (strict loopback-only WKContentRuleList +
 * navigation policy + isolated WKWebsiteDataStore), pure monochrome window chrome,
 * readiness-pipe server boot, and one-time cookie pairing. */

#import <Cocoa/Cocoa.h>
#import <Security/Security.h>
#import <WebKit/WebKit.h>
#import <arpa/inet.h>
#import <fcntl.h>
#import <netinet/in.h>
#import <signal.h>
#import <sys/socket.h>
#import <sys/stat.h>
#import <unistd.h>

static NSString *const kOcgnullContentRuleId = @"ocgnull-loopback-only-wall-v4";
static NSString *const kOcgnullDataStoreUUID = @"6F43A9C2-8B1E-4D7A-9C35-2A7E1B8C9D40";

static NSString *const kThemeKey = @"opencode-theme-id";
static NSString *const kSchemeKey = @"opencode-color-scheme";

static BOOL ocgnullIsAppearancePreference(id key, id value) {
  if (![key isKindOfClass:NSString.class] || ![value isKindOfClass:NSString.class]) return NO;
  if ([key isEqual:kSchemeKey]) return [@[@"dark", @"light", @"system"] containsObject:value];
  if (![key isEqual:kThemeKey] || ![value length] || [value length] > 128) return NO;
  return [value rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location == NSNotFound;
}

static BOOL ocgnullIsLoopbackHost(NSString *host) {
  if (!host || host.length == 0) return NO;
  NSString *lower = host.lowercaseString;
  return [lower isEqualToString:@"127.0.0.1"] ||
         [lower isEqualToString:@"localhost"] ||
         [lower isEqualToString:@"::1"] ||
         [lower isEqualToString:@"[::1]"];
}

static BOOL ocgnullIsLoopbackURL(NSURL *url) {
  if (!url) return NO;
  NSString *scheme = url.scheme.lowercaseString;
  return [scheme isEqualToString:@"http"] && ocgnullIsLoopbackHost(url.host) &&
         !url.user && !url.password && url.port.integerValue > 0 && url.port.integerValue <= UINT16_MAX;
}

static BOOL ocgnullMatchesServer(NSURL *url, NSURL *server) {
  return ocgnullIsLoopbackURL(url) && [url.host.lowercaseString isEqualToString:server.host.lowercaseString] &&
         [url.port isEqual:server.port];
}

static BOOL ocgnullIsSafeExternalURL(NSURL *url) {
  if (!url) return NO;
  NSString *scheme = url.scheme.lowercaseString;
  if (![scheme isEqualToString:@"http"] && ![scheme isEqualToString:@"https"]) {
    return NO;
  }
  return url.host.length > 0 && !url.user && !url.password && !ocgnullIsLoopbackHost(url.host);
}

static NSString *ocgnullLoopbackRuleListJson(void) {
  // Apply to subresources as well as documents. Use the URL itself so a local
  // document cannot implicitly authorize a nonlocal script, image or socket.
  NSMutableArray *rules = [NSMutableArray arrayWithObject:
    @{@"trigger": @{@"url-filter": @".*"}, @"action": @{@"type": @"block"}}];
  // The content blocker dialect has no regex alternation.
  NSMutableArray *allowed = [NSMutableArray arrayWithArray:@[@"^about:blank$", @"^about:srcdoc$"]];
  for (NSString *scheme in @[@"http", @"ws"]) {
    for (NSString *host in @[@"127\\.0\\.0\\.1", @"localhost", @"\\[::1\\]"]) {
      [allowed addObject:[NSString stringWithFormat:@"^%@://%@:[0-9]+/", scheme, host]];
    }
  }
  // Local attachments and generated previews may use data or blob URLs. Keep
  // these exceptions off documents and scripts, even for nested frames.
  for (NSString *pattern in @[@"^data:", @"^blob:http://127\\.0\\.0\\.1:[0-9]+/"]) {
    [rules addObject:@{@"trigger": @{@"url-filter": pattern, @"resource-type": @[@"image", @"media", @"font"]},
                       @"action": @{@"type": @"ignore-previous-rules"}}];
  }
  for (NSString *pattern in allowed) {
    [rules addObject:@{@"trigger": @{@"url-filter": pattern}, @"action": @{@"type": @"ignore-previous-rules"}}];
  }
  NSData *json = [NSJSONSerialization dataWithJSONObject:rules options:0 error:NULL];
  return [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
}

static NSString *_Nullable ocgnullGenerate512BitToken(void) {
  uint8_t bytes[64];
  if (SecRandomCopyBytes(kSecRandomDefault, sizeof(bytes), bytes) != errSecSuccess) {
    return nil;
  }
  NSMutableString *hex = [NSMutableString stringWithCapacity:sizeof(bytes) * 2];
  for (size_t i = 0; i < sizeof(bytes); i++) {
    [hex appendFormat:@"%02x", bytes[i]];
  }
  memset(bytes, 0, sizeof(bytes));
  return hex;
}

static BOOL ocgnullIsDarkAppearance(NSAppearance *appearance) {
  NSAppearance *effective = appearance ?: NSApp.effectiveAppearance;
  NSAppearanceName match = [effective bestMatchFromAppearancesWithNames:@[
    NSAppearanceNameDarkAqua,
    NSAppearanceNameAqua,
  ]];
  return [match isEqualToString:NSAppearanceNameDarkAqua];
}

static NSColor *ocgnullGroundColor(NSAppearance *appearance) {
  return ocgnullIsDarkAppearance(appearance)
             ? [NSColor colorWithSRGBRed:0.0 green:0.0 blue:0.0 alpha:1.0]
             : [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:1.0];
}

static uint16_t ocgnullReadReadyPort(int fd) {
  // The server binds port 0 itself and writes one short line. Read at most six
  // bytes, including newline. Startup timeout and child exit both close the pipe.
  unsigned port = 0;
  for (int i = 0; i < 6; i++) {
    unsigned char c;
    ssize_t n;
    do {
      n = read(fd, &c, 1);
    } while (n == -1 && errno == EINTR);
    if (n != 1) return 0;
    if (c == '\n') return port <= UINT16_MAX ? (uint16_t)port : 0;
    if (c < '0' || c > '9') return 0;
    port = port * 10 + c - '0';
  }
  return 0;
}

static BOOL ocgnullProbeLoopbackPort(NSURL *url) {
  uint16_t port = url.port.unsignedShortValue;
  if ([url.host containsString:@":"]) {
    int fd = socket(AF_INET6, SOCK_STREAM, 0);
    if (fd < 0) return NO;
    struct sockaddr_in6 addr = {.sin6_family = AF_INET6, .sin6_port = htons(port), .sin6_addr = in6addr_loopback};
    BOOL ok = connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0;
    close(fd);
    return ok;
  }
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return NO;
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
  BOOL ok = (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0);
  close(fd);
  return ok;
}

static BOOL ocgnullRunSelfTest(void) {
  if (!ocgnullIsLoopbackURL([NSURL URLWithString:@"http://127.0.0.1:4096/"])) return NO;
  if (!ocgnullIsLoopbackURL([NSURL URLWithString:@"http://localhost:4096/session"])) return NO;
  if (!ocgnullIsLoopbackURL([NSURL URLWithString:@"http://[::1]:4096/"])) return NO;
  if (ocgnullIsLoopbackURL([NSURL URLWithString:@"https://example.invalid/update"])) return NO;
  if (ocgnullIsLoopbackURL([NSURL URLWithString:@"https://127.evil.com/exfil"])) return NO;
  if (ocgnullIsLoopbackURL([NSURL URLWithString:@"http://169.254.169.254/latest/meta-data/"])) return NO;
  if (!ocgnullIsSafeExternalURL([NSURL URLWithString:@"https://github.com/heuraxiom/ocgnull"])) return NO;
  if (!ocgnullIsSafeExternalURL([NSURL URLWithString:@"https://auth.x.ai/oauth/authorize"])) return NO;
  if (!ocgnullIsSafeExternalURL([NSURL URLWithString:@"https://auth.openai.com/oauth/authorize"])) return NO;
  if (ocgnullIsSafeExternalURL([NSURL URLWithString:@"file:///etc/passwd"])) return NO;
  if (ocgnullIsSafeExternalURL([NSURL URLWithString:@"javascript:alert(1)"])) return NO;
  NSString *token = ocgnullGenerate512BitToken();
  if (!token || token.length != 128) return NO;
  NSData *jsonData = [ocgnullLoopbackRuleListJson() dataUsingEncoding:NSUTF8StringEncoding];
  NSError *err = nil;
  id parsed = [NSJSONSerialization JSONObjectWithData:jsonData options:0 error:&err];
  if (err != nil || ![parsed isKindOfClass:[NSArray class]]) return NO;
  NSURL *base = [NSURL URLWithString:@"http://127.0.0.1:4096/"];
  if (!ocgnullMatchesServer([base URLByAppendingPathComponent:@"auth/desktop/connect"], base)) return NO;
  if (ocgnullMatchesServer([NSURL URLWithString:@"http://127.0.0.1:4097/"], base)) return NO;
  if (ocgnullIsLoopbackURL([NSURL URLWithString:@"data:text/plain,example"])) return NO;
  if (ocgnullIsSafeExternalURL([NSURL URLWithString:@"file:///test"]) ||
      ocgnullIsSafeExternalURL([NSURL URLWithString:@"https://name@example.invalid/"]) ||
      ocgnullIsSafeExternalURL(base) ||
      !ocgnullIsSafeExternalURL([NSURL URLWithString:@"https://example.invalid/"])) return NO;
  for (NSDictionary *rule in parsed) {
    NSDictionary *trigger = rule[@"trigger"];
    NSString *filter = trigger[@"url-filter"];
    if (([filter hasPrefix:@"^data:"] || [filter hasPrefix:@"^blob:"]) &&
        ![trigger[@"resource-type"] isEqual:@[@"image", @"media", @"font"]]) return NO;
  }
  if (!ocgnullIsAppearancePreference(kSchemeKey, @"system") ||
      !ocgnullIsAppearancePreference(kThemeKey, @"alabaster") ||
      ocgnullIsAppearancePreference(@"other", @"test") ||
      ocgnullIsAppearancePreference(kSchemeKey, @"unknown")) return NO;
  NSDictionary *lines = @{@"65535\n": @65535, @"1\n": @1, @"65536\n": @0,
                          @"-1\n": @0, @"0\n": @0, @"foo\n": @0, @"99": @0, @"123456\n": @0};
  for (NSString *line in lines) {
    NSPipe *pipe = [NSPipe pipe];
    [pipe.fileHandleForWriting writeData:[line dataUsingEncoding:NSASCIIStringEncoding]];
    [pipe.fileHandleForWriting closeFile];
    if (ocgnullReadReadyPort(pipe.fileHandleForReading.fileDescriptor) != [lines[line] unsignedShortValue]) return NO;
  }
  return YES;
}

@interface OcgnullAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply, NSURLSessionTaskDelegate>
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) NSTask *serverTask;
@property (nonatomic, strong) NSFileHandle *serverLease;
@property (nonatomic, strong) dispatch_semaphore_t serverExited;
@property (nonatomic, strong) NSURL *serverURL;
@property (nonatomic, strong) NSURLRequest *initialRequest;
@property (nonatomic, strong) dispatch_group_t preferencesReady;
@property (nonatomic, strong) NSString *home;
@property (nonatomic, strong) NSMutableDictionary *preferences;
@property (nonatomic, strong) NSStackView *errorView;
@property (nonatomic, assign) BOOL ruleListReady;
@property (nonatomic, assign) BOOL loadedInitialURL;
@property (nonatomic, assign) BOOL shuttingDown;
@end

@implementation OcgnullAppDelegate

- (NSString *)resolveCliBinaryPath {
  NSString *envOverride = NSProcessInfo.processInfo.environment[@"OCGNULL_BIN"];
  if (envOverride.length > 0 && [[NSFileManager defaultManager] isExecutableFileAtPath:envOverride]) {
    return envOverride;
  }
  NSString *bundlePath = NSBundle.mainBundle.bundlePath;
  NSString *bundledHelper = [bundlePath stringByAppendingPathComponent:@"Contents/Helpers/ocgnull"];
  if ([[NSFileManager defaultManager] isExecutableFileAtPath:bundledHelper]) {
    return bundledHelper;
  }
  return nil;
}

- (NSString *)resolveServiceRegistrationPath:(NSDictionary<NSString *, NSString *> *)env {
  NSString *channel = env[@"OCGNULL_CHANNEL"] ?: NSBundle.mainBundle.infoDictionary[@"ServiceChannel"] ?: @"local";
  NSString *filename = @"service.json";
  if (![channel isEqualToString:@"latest"] &&
      ![channel isEqualToString:@"dev"] &&
      ![channel isEqualToString:@"beta"] &&
      ![channel isEqualToString:@"next"]) {
    NSMutableString *sanitized = [NSMutableString stringWithCapacity:channel.length];
    NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"];
    for (NSUInteger i = 0; i < channel.length; i++) {
      unichar ch = [channel characterAtIndex:i];
      if ([allowed characterIsMember:ch]) {
        [sanitized appendFormat:@"%C", ch];
      } else {
        [sanitized appendString:@"-"];
      }
    }
    filename = [NSString stringWithFormat:@"service-%@.json", sanitized];
  }

  return [[self.home stringByAppendingPathComponent:@"state"] stringByAppendingPathComponent:filename];
}

- (NSString *)preferencesPath {
  return [self.home stringByAppendingPathComponent:@"desktop.plist"];
}

- (void)savePreferences {
  [self.preferences writeToFile:self.preferencesPath atomically:YES];
}

- (void)preparePreferences {
  // Read the saved appearance and frame while AppKit initializes. The main
  // queue takes ownership of preferences once this group completes.
  self.preferencesReady = dispatch_group_create();
  dispatch_group_async(self.preferencesReady, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    NSString *override = NSProcessInfo.processInfo.environment[@"OCGNULL_HOME"];
    self.home = override.length ? [NSURL fileURLWithPath:override].standardizedURL.path
                                : [NSHomeDirectory() stringByAppendingPathComponent:@".ocgnull"];
    self.preferences = [NSMutableDictionary dictionaryWithContentsOfFile:self.preferencesPath] ?: [NSMutableDictionary new];
  });
}

- (void)setupMenus {
  NSMenu *mainMenu = [[NSMenu alloc] init];

  NSMenuItem *appItem = [[NSMenuItem alloc] init];
  NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"ocgnull"];
  [appMenu addItemWithTitle:@"About ocgnull" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
  [appMenu addItem:[NSMenuItem separatorItem]];
  [appMenu addItemWithTitle:@"Hide ocgnull" action:@selector(hide:) keyEquivalent:@"h"];
  NSMenuItem *hideOthers = [appMenu addItemWithTitle:@"Hide Others"
                                              action:@selector(hideOtherApplications:)
                                       keyEquivalent:@"h"];
  hideOthers.keyEquivalentModifierMask = NSEventModifierFlagOption | NSEventModifierFlagCommand;
  [appMenu addItemWithTitle:@"Show All" action:@selector(unhideAllApplications:) keyEquivalent:@""];
  [appMenu addItem:[NSMenuItem separatorItem]];
  [appMenu addItemWithTitle:@"Quit ocgnull" action:@selector(terminate:) keyEquivalent:@"q"];
  appItem.submenu = appMenu;
  [mainMenu addItem:appItem];

  NSMenuItem *editItem = [[NSMenuItem alloc] init];
  NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
  [editMenu addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
  NSMenuItem *redo = [editMenu addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"z"];
  redo.keyEquivalentModifierMask = NSEventModifierFlagShift | NSEventModifierFlagCommand;
  [editMenu addItem:[NSMenuItem separatorItem]];
  [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
  [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
  [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
  [editMenu addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
  editItem.submenu = editMenu;
  [mainMenu addItem:editItem];

  NSMenuItem *viewItem = [[NSMenuItem alloc] init];
  NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"View"];
  NSMenuItem *reload = [[NSMenuItem alloc] initWithTitle:@"Reload" action:@selector(reloadWebView:) keyEquivalent:@"r"];
  reload.target = self;
  [viewMenu addItem:reload];
  [viewMenu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *zoomIn = [[NSMenuItem alloc] initWithTitle:@"Actual Size" action:@selector(resetZoom:) keyEquivalent:@"0"];
  zoomIn.target = self;
  [viewMenu addItem:zoomIn];
  NSMenuItem *zoomPlus = [[NSMenuItem alloc] initWithTitle:@"Zoom In" action:@selector(zoomIn:) keyEquivalent:@"+"];
  zoomPlus.target = self;
  [viewMenu addItem:zoomPlus];
  NSMenuItem *zoomMinus = [[NSMenuItem alloc] initWithTitle:@"Zoom Out" action:@selector(zoomOut:) keyEquivalent:@"-"];
  zoomMinus.target = self;
  [viewMenu addItem:zoomMinus];
  [viewMenu addItem:[NSMenuItem separatorItem]];
  [viewMenu addItemWithTitle:@"Enter Full Screen" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
  viewItem.submenu = viewMenu;
  [mainMenu addItem:viewItem];

  NSMenuItem *windowItem = [[NSMenuItem alloc] init];
  NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:@"Window"];
  [windowMenu addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
  [windowMenu addItemWithTitle:@"Zoom" action:@selector(performZoom:) keyEquivalent:@""];
  [windowMenu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *close = [windowMenu addItemWithTitle:@"Close Window" action:@selector(closeWindow:) keyEquivalent:@"w"];
  close.target = self;
  windowItem.submenu = windowMenu;
  [mainMenu addItem:windowItem];
  NSApp.windowsMenu = windowMenu;

  NSApp.mainMenu = mainMenu;
}

- (BOOL)validateMenuItem:(NSMenuItem *)item {
  if (item.action != @selector(closeWindow:)) return YES;
  NSWindow *target = NSApp.keyWindow ?: self.window;
  return target.visible && !target.attachedSheet && (target.styleMask & NSWindowStyleMaskClosable);
}

- (void)closeWindow:(id)sender {
  // Preserve the responder chain for auxiliary windows and sheets. During
  // activation the dashboard can be visible without a key window.
  NSWindow *key = NSApp.keyWindow;
  if (key && [NSApp sendAction:@selector(performClose:) to:nil from:sender]) return;
  NSWindow *target = key ?: self.window;
  if (target.visible && !target.attachedSheet) [target performClose:sender];
}

- (void)reloadWebView:(id)sender {
  (void)sender;
  if (self.loadedInitialURL && self.ruleListReady && !self.errorView && ocgnullMatchesServer(self.webView.URL, self.serverURL)) {
    [self.webView reload];
  }
}

- (void)zoomIn:(id)sender {
  (void)sender;
  self.webView.pageZoom = MIN(2.0, self.webView.pageZoom + 0.1);
}

- (void)zoomOut:(id)sender {
  (void)sender;
  self.webView.pageZoom = MAX(0.6, self.webView.pageZoom - 0.1);
}

- (void)resetZoom:(id)sender {
  (void)sender;
  self.webView.pageZoom = 1.0;
}

- (void)applyWindowAppearance {
  if (!self.window) return;
  NSString *scheme = self.preferences[kSchemeKey];
  NSAppearance *forced = nil;
  if ([scheme isEqual:@"dark"]) forced = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
  if ([scheme isEqual:@"light"]) forced = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
  if (self.window.appearance != forced) self.window.appearance = forced;
  NSColor *ground = ocgnullGroundColor(self.window.effectiveAppearance);
  self.window.backgroundColor = ground;
  self.window.hasShadow = NO;
  self.window.contentView.wantsLayer = YES;
  self.window.contentView.layer.backgroundColor = ground.CGColor;
  self.webView.underPageBackgroundColor = ground;
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
  (void)object;
  (void)change;
  (void)context;
  if ([keyPath isEqualToString:@"effectiveAppearance"]) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self applyWindowAppearance];
    });
  }
}

- (void)installContentRuleList {
  __weak typeof(self) weakSelf = self;
  WKContentRuleListStore *ruleStore = [WKContentRuleListStore defaultStore];

  void (^attachRuleList)(WKContentRuleList *, NSError *) = ^(WKContentRuleList *ruleList, NSError *error) {
    dispatch_async(dispatch_get_main_queue(), ^{
      typeof(self) strongSelf = weakSelf;
      if (!strongSelf || strongSelf.shuttingDown) return;
      if (ruleList && !error) {
        [strongSelf.webView.configuration.userContentController addContentRuleList:ruleList];
        strongSelf.ruleListReady = YES;
        [strongSelf maybeLoadServerURL];
      } else {
        strongSelf.ruleListReady = NO;
        [strongSelf renderErrorPage:@"Security policy failed to initialize"
                             detail:@"Could not install the local content rules. Restart the app to try again."];
      }
    });
  };

  [ruleStore lookUpContentRuleListForIdentifier:kOcgnullContentRuleId
                              completionHandler:^(WKContentRuleList *cachedList, NSError *lookupError) {
                                if (cachedList && !lookupError) {
                                  attachRuleList(cachedList, nil);
                                  return;
                                }
                                [ruleStore compileContentRuleListForIdentifier:kOcgnullContentRuleId
                                                        encodedContentRuleList:ocgnullLoopbackRuleListJson()
                                                             completionHandler:attachRuleList];
                              }];
}

- (void)setupWindow {
  NSRect frame = NSMakeRect(0, 0, 1280, 840);
  NSWindowStyleMask style = NSWindowStyleMaskTitled |
                            NSWindowStyleMaskClosable |
                            NSWindowStyleMaskMiniaturizable |
                            NSWindowStyleMaskResizable |
                            NSWindowStyleMaskFullSizeContentView;
  self.window = [[NSWindow alloc] initWithContentRect:frame
                                            styleMask:style
                                              backing:NSBackingStoreBuffered
                                                defer:NO];
  self.window.title = @"ocgnull";
  self.window.titleVisibility = NSWindowTitleHidden;
  self.window.titlebarAppearsTransparent = YES;
  self.window.hasShadow = NO;
  self.window.minSize = NSMakeSize(640, 480);
  self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
  self.window.delegate = self;
  self.window.releasedWhenClosed = NO;
  self.window.restorable = NO;
  NSString *frameString = self.preferences[@"window"];
  if ([frameString isKindOfClass:NSString.class]) {
    [self.window setFrameFromString:frameString];
  } else {
    [self.window center];
  }

  // Paint pure-ground NSWindow immediately so first window frame commits before WebKit process spinup.
  [self applyWindowAppearance];
  [self.window addObserver:self forKeyPath:@"effectiveAppearance" options:NSKeyValueObservingOptionNew context:NULL];
  [self.window makeKeyAndOrderFront:nil];
  [self.window displayIfNeeded];
  [NSApp activate];
}

- (void)setupWebView {
  if (self.webView || !self.window) return;
  WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
  // Keep the original application store for the default profile only. Give
  // explicit profiles independent stores, separate from Safari and each other.
  NSUUID *storeID = [[NSUUID alloc] initWithUUIDString:kOcgnullDataStoreUUID];
  if (NSProcessInfo.processInfo.environment[@"OCGNULL_HOME"].length) {
    NSString *saved = self.preferences[@"storeID"];
    storeID = [saved isKindOfClass:NSString.class] ? [[NSUUID alloc] initWithUUIDString:saved] : nil;
    if (!storeID) {
      storeID = NSUUID.UUID;
      self.preferences[@"storeID"] = storeID.UUIDString;
      [self savePreferences];
    }
  }
  config.websiteDataStore = [WKWebsiteDataStore dataStoreForIdentifier:storeID];
  config.preferences.elementFullscreenEnabled = YES;

  WKUserContentController *ucc = config.userContentController;
  [ucc addScriptMessageHandler:self name:@"ocgnullWindowDrag"];
  [ucc addScriptMessageHandler:self name:@"ocgnullAppearance"];
  [ucc addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"ocgnullOpenExternal"];

  NSString *chromeScriptSrc =
      @"(function(){"
       "document.documentElement.dataset.ocgnullMacosApp='1';"
       "var s=document.createElement('style');"
       "s.textContent="
       "'html[data-ocgnull-macos-app=\"1\"] body{padding-top:28px !important;box-sizing:border-box !important;}'"
       "+'html[data-ocgnull-macos-app=\"1\"] #root{height:calc(100dvh - 28px) !important;}'"
       "+'html,body{overscroll-behavior:none;}';"
       "(document.head||document.documentElement).appendChild(s);"
       "document.addEventListener('mousedown',function(e){"
       "  if(e.button!==0)return;"
       "  var el=e.target;"
       "  if(!el||!(el instanceof Element))return;"
       "  if(el.closest('button,a,input,textarea,select,[role=\"button\"],[contenteditable=\"true\"],[data-no-drag]'))return;"
       "  if(e.clientY<=36||el.closest('[data-tauri-drag-region],[data-slot=\"sidebar-header\"],header[data-slot=\"titlebar-v2\"]')){"
       "    try{window.webkit.messageHandlers.ocgnullWindowDrag.postMessage('start');}catch(_){}"
       "  }"
       "},{passive:true});"
       "})();";
  WKUserScript *chromeScript = [[WKUserScript alloc] initWithSource:chromeScriptSrc
                                                      injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                   forMainFrameOnly:YES];
  [ucc addUserScript:chromeScript];

  self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:config];
  self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  self.webView.navigationDelegate = self;
  self.webView.UIDelegate = self;
  [self.webView setValue:@NO forKey:@"drawsBackground"];
  [self.window.contentView addSubview:self.webView];

  [self applyWindowAppearance];
  [self installContentRuleList];
}

- (void)maybeLoadServerURL {
  if (self.loadedInitialURL || self.shuttingDown || self.errorView || !self.ruleListReady || !self.initialRequest) return;
  // The private server gets a new origin each launch. Seed only committed
  // appearance choices, leaving all other site data scoped to its own origin.
  NSMutableDictionary *theme = [NSMutableDictionary dictionary];
  for (NSString *key in @[kThemeKey, kSchemeKey]) {
    if (ocgnullIsAppearancePreference(key, self.preferences[key])) theme[key] = self.preferences[key];
  }
  if (theme.count) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:theme options:0 error:NULL];
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    NSString *script = [NSString stringWithFormat:
        @"(function(){try{"
         "if(sessionStorage.getItem('desktop-appearance-seeded'))return;"
         "for(const [key,value] of Object.entries(%@))localStorage.setItem(key,value);"
         "sessionStorage.setItem('desktop-appearance-seeded','1')"
         "}catch{}})()", json];
    [self.webView.configuration.userContentController addUserScript:
      [[WKUserScript alloc] initWithSource:script injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
  }
  self.loadedInitialURL = YES;
  [self.webView loadRequest:self.initialRequest];
  self.initialRequest = nil;
}

- (void)renderErrorPage:(NSString *)title detail:(NSString *)detail {
  // Native labels also work when WebKit policy installation itself fails.
  if (self.shuttingDown || self.errorView) return;
  self.initialRequest = nil;
  [self.webView stopLoading];
  self.webView.hidden = YES;
  NSTextField *heading = [NSTextField labelWithString:title];
  heading.font = [NSFont systemFontOfSize:15 weight:NSFontWeightSemibold];
  NSTextField *body = [NSTextField wrappingLabelWithString:detail];
  body.font = [NSFont systemFontOfSize:13];
  body.preferredMaxLayoutWidth = 448;
  self.errorView = [NSStackView stackViewWithViews:@[heading, body]];
  self.errorView.orientation = NSUserInterfaceLayoutOrientationVertical;
  self.errorView.alignment = NSLayoutAttributeLeading;
  self.errorView.spacing = 12;
  self.errorView.translatesAutoresizingMaskIntoConstraints = NO;
  NSView *content = self.window.contentView;
  [content addSubview:self.errorView];
  [NSLayoutConstraint activateConstraints:@[
    [self.errorView.centerXAnchor constraintEqualToAnchor:content.centerXAnchor],
    [self.errorView.centerYAnchor constraintEqualToAnchor:content.centerYAnchor],
    [self.errorView.widthAnchor constraintLessThanOrEqualToConstant:448],
  ]];
  [self stopLocalServer];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response
                    newRequest:(NSURLRequest *)request
             completionHandler:(void (^)(NSURLRequest *))completionHandler {
  (void)session;
  (void)task;
  (void)response;
  (void)request;
  completionHandler(nil);
}

- (void)connectToServer:(NSURL *)baseURL password:(NSString *)password {
  if (self.shuttingDown || self.errorView || !ocgnullIsLoopbackURL(baseURL) || !password.length) return;
  self.serverURL = baseURL;
  NSURL *endpoint = [baseURL URLByAppendingPathComponent:@"auth/desktop"];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:endpoint];
  req.HTTPMethod = @"POST";
  req.timeoutInterval = 5;
  NSString *raw = [NSString stringWithFormat:@"ocgnull:%@", password];
  NSString *b64 = [[raw dataUsingEncoding:NSUTF8StringEncoding] base64EncodedStringWithOptions:0];
  [req setValue:[@"Basic " stringByAppendingString:b64] forHTTPHeaderField:@"Authorization"];

  NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
  cfg.URLCache = nil;
  cfg.HTTPCookieStorage = nil;
  cfg.URLCredentialStorage = nil;
  cfg.connectionProxyDictionary = @{};
  cfg.timeoutIntervalForResource = 5;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg delegate:self delegateQueue:NSOperationQueue.mainQueue];
  [[session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
    if (self.shuttingDown || self.errorView) return;
    id json = nil;
    if (!error && [response isKindOfClass:NSHTTPURLResponse.class] &&
        ((NSHTTPURLResponse *)response).statusCode == 200 && data.length && data.length < 1024) {
      json = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    }
    NSString *code = [json isKindOfClass:NSDictionary.class] ? json[@"code"] : nil;
    if (![code isKindOfClass:NSString.class] || code.length != 86 ||
        [code rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) {
      [self renderErrorPage:@"Could not connect to the local server"
                     detail:@"Restart the local service and use the same build for the app and server."];
      return;
    }
    NSURL *url = [baseURL URLByAppendingPathComponent:@"auth/desktop/connect"];
    NSMutableURLRequest *initial = [NSMutableURLRequest requestWithURL:url];
    initial.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    [initial setValue:code forHTTPHeaderField:@"X-Desktop-Ticket"];
    self.initialRequest = initial;
    [self maybeLoadServerURL];
  }] resume];
  [session finishTasksAndInvalidate];
}

- (NSDictionary *)discoverSharedService:(NSDictionary<NSString *, NSString *> *)env invalid:(BOOL *)invalid {
  NSString *path = [self resolveServiceRegistrationPath:env];
  int dir = open(path.stringByDeletingLastPathComponent.fileSystemRepresentation,
                 O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (dir < 0) {
    *invalid = errno != ENOENT;
    return nil;
  }
  int fd = openat(dir, path.lastPathComponent.fileSystemRepresentation, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW);
  if (fd < 0) {
    *invalid = errno != ENOENT;
    close(dir);
    return nil;
  }
  struct stat parent, file;
  *invalid = YES;
  BOOL safe = fstat(dir, &parent) == 0 && parent.st_uid == geteuid() && (parent.st_mode & 0777) == 0700 &&
              fstat(fd, &file) == 0 && S_ISREG(file.st_mode) && file.st_uid == geteuid() &&
              (file.st_mode & 0777) == 0600 && file.st_size > 0 && file.st_size <= 16384;
  close(dir);
  NSData *data = nil;
  if (safe) {
    char bytes[16384];
    ssize_t n = read(fd, bytes, sizeof(bytes));
    if (n == file.st_size) data = [NSData dataWithBytes:bytes length:(NSUInteger)n];
  }
  close(fd);
  if (!data) return nil;
  id json = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
  if (![json isKindOfClass:NSDictionary.class]) return nil;
  NSNumber *pid = json[@"pid"];
  if (![pid isKindOfClass:NSNumber.class] || pid.intValue <= 0) return nil;
  if (kill(pid.intValue, 0) != 0) {
    *invalid = errno != ESRCH;
    return nil;
  }
  NSString *url = json[@"url"];
  NSString *password = json[@"password"];
  if (![url isKindOfClass:NSString.class] || ![password isKindOfClass:NSString.class] || password.length != 86) return nil;
  NSURL *base = [NSURL URLWithString:url];
  if (!ocgnullIsLoopbackURL(base) || base.query || base.fragment ||
      (base.path.length && ![base.path isEqualToString:@"/"]) || !ocgnullProbeLoopbackPort(base)) return nil;
  *invalid = NO;
  return @{@"url": base, @"password": password};
}

- (void)startLocalServer {
  NSDictionary *env = NSProcessInfo.processInfo.environment;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    BOOL profileReady = [NSFileManager.defaultManager createDirectoryAtPath:self.home withIntermediateDirectories:YES
                                                                attributes:@{NSFilePosixPermissions: @0700} error:NULL];
    BOOL invalid = NO;
    NSDictionary *service = profileReady ? [self discoverSharedService:env invalid:&invalid] : nil;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (self.shuttingDown || self.errorView) return;
      if (!profileReady) {
        [self renderErrorPage:@"Could not open the profile" detail:@"Check the permissions for OCGNULL_HOME."];
      } else if (invalid) {
        [self renderErrorPage:@"Could not verify the local service"
                       detail:@"Check the service permissions and restart the local service."];
      } else if (service) {
        [self connectToServer:service[@"url"] password:service[@"password"]];
      } else {
        [self startPrivateServer];
      }
      // Start pairing or launch and register the child before WebKit's
      // synchronous setup. Navigation still waits for both policy and ticket.
      if (!self.shuttingDown && !self.errorView) [self setupWebView];
    });
  });
}

- (void)startPrivateServer {
  NSString *cli = [self resolveCliBinaryPath];
  if (!cli) {
    [self renderErrorPage:@"Missing server executable"
                   detail:@"Rebuild the app with just install or set OCGNULL_BIN to an executable path."];
    return;
  }
  NSString *secret = ocgnullGenerate512BitToken();
  if (!secret) {
    [self renderErrorPage:@"Could not secure the connection" detail:@"Unable to create a server credential."];
    return;
  }

  NSMutableDictionary<NSString *, NSString *> *env = [NSProcessInfo.processInfo.environment mutableCopy];
  [env removeObjectsForKeys:@[@"OCGNULL_PASSWORD", @"OCGNULL_SERVER_PASSWORD"]];
  env[@"OCGNULL_HOME"] = self.home;
  env[@"PATH"] = [NSString stringWithFormat:@"/opt/homebrew/bin:/usr/local/bin:%@:/usr/sbin:/sbin",
                    env[@"PATH"] ?: @"/usr/bin:/bin"];
  NSPipe *bootstrap = [NSPipe pipe];
  NSPipe *ready = [NSPipe pipe];
  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:cli];
  task.arguments = @[@"serve", @"--hostname", @"127.0.0.1", @"--port", @"0",
                     @"--bootstrap-fd", @"0", @"--ready-fd", @"1"];
  task.currentDirectoryURL = [NSURL fileURLWithPath:self.home];
  task.environment = env;
  task.standardInput = bootstrap;
  task.standardOutput = ready;
  task.standardError = NSFileHandle.fileHandleWithNullDevice;

  dispatch_semaphore_t exited = dispatch_semaphore_create(0);
  __weak typeof(self) weakSelf = self;
  task.terminationHandler = ^(NSTask *ended) {
    dispatch_semaphore_signal(exited);
    dispatch_async(dispatch_get_main_queue(), ^{
      typeof(self) app = weakSelf;
      if (app.serverTask != ended) return;
      [app renderErrorPage:@"Local server stopped" detail:@"Restart the app to reconnect."];
    });
  };
  if (![task launchAndReturnError:NULL]) {
    [self renderErrorPage:@"Could not start the local server" detail:@"Check that the server executable can run."];
    return;
  }
  // Start, registration and termination all run on the main queue. A quit can
  // never race past an unregistered child. The write end stays open as a lease.
  self.serverTask = task;
  self.serverExited = exited;
  self.serverLease = bootstrap.fileHandleForWriting;
  fcntl(self.serverLease.fileDescriptor, F_SETNOSIGPIPE, 1);
  NSData *line = [[secret stringByAppendingString:@"\n"] dataUsingEncoding:NSASCIIStringEncoding];
  if (![self.serverLease writeData:line error:NULL]) {
    [self renderErrorPage:@"Local server initialization failed" detail:@"Restart the app to reconnect."];
    return;
  }
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if (self.serverTask == task && !self.serverURL) {
      [self renderErrorPage:@"Local server did not start in time" detail:@"Restart the app to reconnect."];
    }
  });
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    uint16_t port = ocgnullReadReadyPort(ready.fileHandleForReading.fileDescriptor);
    [ready.fileHandleForReading closeFile];
    dispatch_async(dispatch_get_main_queue(), ^{
      if (self.serverTask != task || self.shuttingDown || self.errorView) return;
      if (!port) {
        [self renderErrorPage:@"No local server address" detail:@"The server did not report a valid listening port."];
        return;
      }
      NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%u/", port];
      [self connectToServer:[NSURL URLWithString:url] password:secret];
    });
  });
}

- (void)stopLocalServer {
  NSTask *task = self.serverTask;
  self.serverTask = nil;
  [self.serverLease closeFile];
  self.serverLease = nil;
  if (!task.running) return;
  // EOF is the graceful shutdown signal. Only the private child can reach
  // this branch. Bound the wait even if it is still initializing.
  if (dispatch_semaphore_wait(self.serverExited, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) && task.running) {
    [task terminate];
    if (dispatch_semaphore_wait(self.serverExited, dispatch_time(DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC)) && task.running) {
      kill(task.processIdentifier, SIGKILL);
    }
  }
}

#pragma mark - WKScriptMessageHandler

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
  (void)userContentController;
  if (!message.frameInfo.isMainFrame || !ocgnullMatchesServer(message.frameInfo.request.URL, self.serverURL)) return;
  if ([message.name isEqualToString:@"ocgnullAppearance"] && [message.body isKindOfClass:NSDictionary.class]) {
    NSString *key = message.body[@"key"];
    NSString *value = message.body[@"value"];
    if (!ocgnullIsAppearancePreference(key, value) || [value isEqual:self.preferences[key]]) return;
    self.preferences[key] = value;
    [self savePreferences];
    [self applyWindowAppearance];
  }
  if ([message.name isEqualToString:@"ocgnullWindowDrag"]) {
    NSEvent *event = NSApp.currentEvent;
    if (event.type == NSEventTypeLeftMouseDown && self.window) {
      [self.window performWindowDragWithEvent:event];
    }
  }
}

// Do not display paths or query strings, which may contain a sign-in code.
- (void)confirmExternalURL:(NSURL *)url completion:(void (^)(BOOL))completion {
  if (!ocgnullIsSafeExternalURL(url) || !self.window.isVisible || self.window.attachedSheet ||
      self.shuttingDown || self.errorView || !ocgnullMatchesServer(self.webView.URL, self.serverURL)) {
    completion(NO);
    return;
  }
  NSAlert *prompt = [[NSAlert alloc] init];
  prompt.messageText = @"Open in your browser?";
  prompt.informativeText = [NSString stringWithFormat:@"%@://%@%@",
                            url.scheme, url.host, url.port ? [@":" stringByAppendingString:url.port.stringValue] : @""];
  [prompt addButtonWithTitle:@"Cancel"];
  [prompt addButtonWithTitle:@"Open"];
  [prompt beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
    BOOL approved = response == NSAlertSecondButtonReturn && !self.shuttingDown && !self.errorView &&
                    ocgnullMatchesServer(self.webView.URL, self.serverURL);
    completion(approved && [[NSWorkspace sharedWorkspace] openURL:url]);
  }];
}

#pragma mark - WKScriptMessageHandlerWithReply

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id _Nullable reply, NSString *_Nullable errorMessage))replyHandler {
  (void)userContentController;
  if (self.shuttingDown || self.errorView || !self.ruleListReady ||
      ![message.name isEqualToString:@"ocgnullOpenExternal"] ||
      !message.frameInfo.isMainFrame ||
      !ocgnullMatchesServer(message.frameInfo.request.URL, self.serverURL) ||
      ![message.body isKindOfClass:NSString.class]) {
    replyHandler(@NO, nil);
    return;
  }
  NSURL *url = [NSURL URLWithString:(NSString *)message.body];
  [self confirmExternalURL:url completion:^(BOOL opened) {
    replyHandler(@(opened), nil);
  }];
}

#pragma mark - WKNavigationDelegate

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
  (void)webView;
  NSURL *url = navigationAction.request.URL;
  if (!self.ruleListReady || self.errorView || self.shuttingDown) {
    decisionHandler(WKNavigationActionPolicyCancel);
    return;
  }
  BOOL subframe = navigationAction.targetFrame && !navigationAction.targetFrame.isMainFrame;
  BOOL embedded = [url.absoluteString isEqualToString:@"about:blank"] ||
                  [url.absoluteString isEqualToString:@"about:srcdoc"];
  if (ocgnullMatchesServer(url, self.serverURL) || (subframe && embedded)) {
    decisionHandler(WKNavigationActionPolicyAllow);
    return;
  }
  if (navigationAction.navigationType == WKNavigationTypeLinkActivated &&
      navigationAction.sourceFrame.isMainFrame && ocgnullMatchesServer(navigationAction.sourceFrame.request.URL, self.serverURL)) {
    [self confirmExternalURL:url completion:^(BOOL opened) { (void)opened; }];
  }
  decisionHandler(WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationResponse:(WKNavigationResponse *)response
                      decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
  (void)webView;
  if (response.isForMainFrame && (!self.ruleListReady || !ocgnullMatchesServer(response.response.URL, self.serverURL) ||
      ([response.response isKindOfClass:NSHTTPURLResponse.class] && ((NSHTTPURLResponse *)response.response).statusCode >= 400))) {
    decisionHandler(WKNavigationResponsePolicyCancel);
    [self renderErrorPage:@"Could not load the dashboard" detail:@"Restart the app to reconnect to the local server."];
    return;
  }
  decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  (void)webView;
  (void)navigation;
  if (error.code != NSURLErrorCancelled) {
    [self renderErrorPage:@"Could not open the dashboard" detail:@"Check the local service and restart the app."];
  }
}

#pragma mark - WKUIDelegate

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
  (void)configuration;
  (void)windowFeatures;
  NSURL *url = navigationAction.request.URL;
  if (!self.ruleListReady || self.errorView || self.shuttingDown) return nil;
  BOOL allowExternal = navigationAction.sourceFrame.isMainFrame &&
                       ocgnullMatchesServer(navigationAction.sourceFrame.request.URL, self.serverURL);
  if (ocgnullMatchesServer(url, self.serverURL)) {
    [webView loadRequest:navigationAction.request];
  } else if (allowExternal && ocgnullIsSafeExternalURL(url)) {
    [self confirmExternalURL:url completion:^(BOOL opened) { (void)opened; }];
  }
  return nil;
}

- (void)webView:(WKWebView *)webView
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
              initiatedByFrame:(WKFrameInfo *)frame
             completionHandler:(void (^)(NSArray<NSURL *> *_Nullable URLs))completionHandler {
  (void)webView;
  (void)frame;
  NSOpenPanel *panel = [NSOpenPanel openPanel];
  panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
  panel.canChooseDirectories = parameters.allowsDirectories;
  panel.canChooseFiles = YES;
  [panel beginSheetModalForWindow:self.window
                completionHandler:^(NSModalResponse response) {
                  completionHandler(response == NSModalResponseOK ? panel.URLs : nil);
                }];
}

#pragma mark - NSApplicationDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  dispatch_group_notify(self.preferencesReady, dispatch_get_main_queue(), ^{
    if (self.shuttingDown) return;
    // Overlap service discovery with the first frame. Its result returns
    // to this queue only after the window is ready to display any errors.
    [self startLocalServer];
    [self setupWindow];
    [self setupMenus];
  });
}

- (void)applicationDidBecomeActive:(NSNotification *)notification {
  (void)notification;
  if (!self.shuttingDown && self.window && !self.window.visible && !self.window.miniaturized) {
    [self.window makeKeyAndOrderFront:nil];
  }
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
  (void)sender;
  if (!self.shuttingDown && self.window && (!flag || !self.window.visible || self.window.miniaturized)) {
    if (self.window.miniaturized) [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
  }
  return YES;
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
  (void)sender;
  return NO;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  (void)notification;
  self.shuttingDown = YES;
  if (self.window) {
    [self.window removeObserver:self forKeyPath:@"effectiveAppearance"];
    if (!(self.window.styleMask & NSWindowStyleMaskFullScreen)) self.preferences[@"window"] = self.window.stringWithSavedFrame;
    [self savePreferences];
  }
  [self stopLocalServer];
}

@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    for (int i = 1; i < argc; i++) {
      if (strcmp(argv[i], "--self-test") == 0) {
        BOOL ok = ocgnullRunSelfTest();
        printf("ocgnull-app self-test: %s\n", ok ? "PASS" : "FAIL");
        return ok ? 0 : 1;
      }
    }
    __attribute__((objc_precise_lifetime)) OcgnullAppDelegate *delegate = [[OcgnullAppDelegate alloc] init];
    [delegate preparePreferences];
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyRegular];
    app.delegate = delegate;
    [app run];
  }
  return 0;
}
