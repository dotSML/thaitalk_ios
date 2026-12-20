import Foundation

/// Swift 6 strict-concurrency helper that catches BOTH Swift `Error`s and Objective-C `NSException`s.
internal enum KhuuObjCException {
    static func perform<T>(_ body: () throws -> T) throws -> T {
        var result: Result<T, Error>?
        try KhuuObjCExceptionCatcher.perform {
            do {
                result = .success(try body())
            } catch {
                result = .failure(error)
            }
        }
        switch result {
        case .success(let value):
            return value
        case .failure(let error):
            throw error
        case .none:
            throw NSError(
                domain: "KhuuObjCException",
                code: -2,
                userInfo: [NSLocalizedDescriptionKey: "Objective-C exception block produced no result"]
            )
        }
    }
}
