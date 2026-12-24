import Foundation
import KhuuCore

/// Shared lookup for copy keys that currently have an English fallback until their
/// translations land in the String Catalogs. Existing catalog entries always win.
enum KhuuCopyLookup {
    static func locale(for language: LanguageCode) -> Locale {
        switch language {
        case .th: return Locale(identifier: "th")
        case .et: return Locale(identifier: "et")
        case .en: return Locale(identifier: "en")
        }
    }

    static func localizedBundle(for locale: Locale) -> Bundle {
        let code = locale.identifier
        if let path = Bundle.main.path(forResource: code, ofType: "lproj"),
           let localized = Bundle(path: path) {
            return localized
        }
        return .main
    }

    static func value(
        _ key: String,
        fallback: String,
        table: String,
        locale: Locale = .current
    ) -> String {
        localizedBundle(for: locale)
            .localizedString(forKey: key, value: fallback, table: table)
    }
}
