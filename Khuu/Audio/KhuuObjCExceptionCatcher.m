#import "KhuuObjCExceptionCatcher.h"

@implementation KhuuObjCExceptionCatcher

+ (BOOL)performBlock:(void (NS_NOESCAPE ^ _Nonnull)(void))tryBlock
                  error:(NSError * _Nullable __autoreleasing * _Nullable)outError {
    @try {
        tryBlock();
        return YES;
    } @catch (NSException *exception) {
        if (outError != NULL) {
            NSMutableDictionary<NSErrorUserInfoKey, id> *userInfo = [NSMutableDictionary dictionary];
            userInfo[NSLocalizedDescriptionKey] =
                exception.reason ?: exception.name ?: @"Unhandled Objective-C exception";
            if (exception.name != nil) {
                userInfo[@"KhuuObjCExceptionName"] = exception.name;
            }
            if (exception.userInfo != nil) {
                userInfo[@"KhuuObjCExceptionUserInfo"] = exception.userInfo;
            }
            *outError = [NSError errorWithDomain:(exception.name ?: @"KhuuObjCException")
                                            code:-1
                                        userInfo:userInfo];
        }
        return NO;
    }
}

@end
