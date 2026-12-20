#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Bridges Objective-C `NSException`s (such as `AVFAudio`'s `com.apple.coreaudio.avfaudio`
/// graph/format assertions) into Swift-catchable `NSError`s.
/// Uses `NS_NOESCAPE` so Swift 6 strict concurrency allows non-Sendable local captures.
@interface KhuuObjCExceptionCatcher : NSObject

+ (BOOL)performBlock:(void (NS_NOESCAPE ^ _Nonnull)(void))tryBlock
                  error:(NSError * _Nullable __autoreleasing * _Nullable)outError
    NS_SWIFT_NAME(perform(_:));

@end

NS_ASSUME_NONNULL_END
