import Foundation

/// Untyped JSON value so unknown web-only account settings round-trip safely through PUT /api/auth/settings.
public enum BangkokJSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case null
    case array([BangkokJSONValue])
    case object([String: BangkokJSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let boolVal = try? container.decode(Bool.self) {
            self = .bool(boolVal)
        } else if let doubleVal = try? container.decode(Double.self) {
            self = .number(doubleVal)
        } else if let stringVal = try? container.decode(String.self) {
            self = .string(stringVal)
        } else if let arrayVal = try? container.decode([BangkokJSONValue].self) {
            self = .array(arrayVal)
        } else if let dictVal = try? container.decode([String: BangkokJSONValue].self) {
            self = .object(dictVal)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let v): try container.encode(v)
        case .number(let v): try container.encode(v)
        case .bool(let v): try container.encode(v)
        case .null: try container.encodeNil()
        case .array(let v): try container.encode(v)
        case .object(let v): try container.encode(v)
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var intValue: Int? {
        guard case .number(let n) = self, n.isFinite, n == n.rounded(.towardZero) else {
            return nil
        }
        return Int(n)
    }

    public var isNull: Bool {
        if case .null = self { return true }
        return false
    }
}

/// Account settings mirrored from bangkok-client/src/app/services/account-settings-schema.ts.
/// Unknown wire keys (e.g. talkRoomName, liveTranslationProvider) live in `preservedExtraFields`
/// and are emitted back untouched on `PUT /api/auth/settings`.
public struct BangkokAccountSettings: Sendable, Equatable {
    public static let knownKeys: Set<String> = [
        "locale",
        "direction",
        "mood",
        "listenerAge",
        "relationship",
        "model",
        "context",
        "modifiers",
        "expandModifiers",
        "reasoningEffort",
        "maxOutputTokens",
        "activePartnerId",
        "backTranslationModel",
    ]

    public var locale: String
    public var direction: BangkokDirection
    public var mood: String
    public var listenerAge: String
    public var relationship: String
    public var model: String
    public var context: String
    public var modifiers: String
    public var expandModifiers: Bool
    public var reasoningEffort: String
    public var maxOutputTokens: Int?
    /// `nil` = unmade choice (ad-hoc), `0` = explicit "Anyone" (ad-hoc), `> 0` = saved partner ID.
    public var activePartnerId: Int?
    public var backTranslationModel: String
    public var preservedExtraFields: [String: BangkokJSONValue]

    public init(
        locale: String = "en",
        direction: BangkokDirection = .enToTh,
        mood: String = "neutral",
        listenerAge: String = "unknown",
        relationship: String = "unknown",
        model: String = BangkokTranslationModelCatalog.defaultModelId,
        context: String = "",
        modifiers: String = "",
        expandModifiers: Bool = false,
        reasoningEffort: String = "default",
        maxOutputTokens: Int? = nil,
        activePartnerId: Int? = nil,
        backTranslationModel: String = BangkokTranslationModelCatalog.defaultBackTranslationModelId,
        preservedExtraFields: [String: BangkokJSONValue] = [:]
    ) {
        self.locale = locale
        self.direction = direction
        self.mood = mood
        self.listenerAge = listenerAge
        self.relationship = relationship
        self.model = model
        self.context = context
        self.modifiers = modifiers
        self.expandModifiers = expandModifiers
        self.reasoningEffort = reasoningEffort
        self.maxOutputTokens = maxOutputTokens
        self.activePartnerId = activePartnerId
        self.backTranslationModel = backTranslationModel
        self.preservedExtraFields = preservedExtraFields
    }

    public static let `default` = BangkokAccountSettings()

    public static func normalize(
        from raw: [String: BangkokJSONValue],
        fallback: BangkokAccountSettings = .default
    ) -> BangkokAccountSettings {
        var next = fallback

        if let locale = raw["locale"]?.stringValue, locale == "en" || locale == "th" {
            next.locale = locale
        }
        if let dirRaw = raw["direction"]?.stringValue, let dir = BangkokDirection(rawValue: dirRaw) {
            next.direction = dir
        }
        if let mood = raw["mood"]?.stringValue { next.mood = mood }
        if let age = raw["listenerAge"]?.stringValue { next.listenerAge = age }
        if let rel = raw["relationship"]?.stringValue { next.relationship = rel }

        if let modelRaw = raw["model"]?.stringValue {
            let resolved = BangkokTranslationModelCatalog.resolveModelId(modelRaw)
            if BangkokTranslationModelCatalog.findOption(resolved) != nil {
                next.model = resolved
            }
        }
        if let backModelRaw = raw["backTranslationModel"]?.stringValue {
            let resolved = BangkokTranslationModelCatalog.resolveModelId(backModelRaw)
            if BangkokTranslationModelCatalog.findOption(resolved) != nil {
                next.backTranslationModel = resolved
            }
        }

        if let ctx = raw["context"]?.stringValue { next.context = ctx }
        if let mods = raw["modifiers"]?.stringValue { next.modifiers = mods }
        if let expand = raw["expandModifiers"]?.boolValue { next.expandModifiers = expand }
        if let effort = raw["reasoningEffort"]?.stringValue { next.reasoningEffort = effort }

        if let rawTokens = raw["maxOutputTokens"] {
            if rawTokens.isNull {
                next.maxOutputTokens = nil
            } else if let n = rawTokens.intValue {
                next.maxOutputTokens = BangkokTranslationModelCatalog.normalizeMaxOutputTokens(n)
            }
        }

        if let rawPartner = raw["activePartnerId"] {
            if rawPartner.isNull {
                next.activePartnerId = nil
            } else if let id = rawPartner.intValue, id >= 0 {
                next.activePartnerId = id
            }
        }

        var extra = fallback.preservedExtraFields
        for (key, value) in raw where !knownKeys.contains(key) {
            extra[key] = value
        }
        next.preservedExtraFields = extra
        return next
    }

    public func toWireObject() -> [String: BangkokJSONValue] {
        var out = preservedExtraFields
        out["locale"] = .string(locale)
        out["direction"] = .string(direction.rawValue)
        out["mood"] = .string(mood)
        out["listenerAge"] = .string(listenerAge)
        out["relationship"] = .string(relationship)
        out["model"] = .string(model)
        out["context"] = .string(context)
        out["modifiers"] = .string(modifiers)
        out["expandModifiers"] = .bool(expandModifiers)
        out["reasoningEffort"] = .string(reasoningEffort)
        out["maxOutputTokens"] = maxOutputTokens.map { .number(Double($0)) } ?? .null
        out["activePartnerId"] = activePartnerId.map { .number(Double($0)) } ?? .null
        out["backTranslationModel"] = .string(backTranslationModel)
        return out
    }

    public func canonicalJSON() -> String {
        let obj = toWireObject()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(obj), let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }
}

// MARK: - Per-message Options & Staleness

public struct BangkokMessageOptions: Sendable, Equatable {
    public var mood: String
    public var listenerAge: String
    public var relationship: String
    public var context: String
    public var modifiers: String

    public init(
        mood: String = "neutral",
        listenerAge: String = "unknown",
        relationship: String = "unknown",
        context: String = "",
        modifiers: String = ""
    ) {
        self.mood = mood
        self.listenerAge = listenerAge
        self.relationship = relationship
        self.context = context
        self.modifiers = modifiers
    }

    public var hasNonDefaultValues: Bool {
        mood != "neutral"
            || listenerAge != "unknown"
            || relationship != "unknown"
            || !context.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !modifiers.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public static func base(
        settings: BangkokAccountSettings,
        activePartner: BangkokPartnerProfileDTO?
    ) -> BangkokMessageOptions {
        BangkokMessageOptions(
            mood: activePartner?.mood ?? settings.mood,
            listenerAge: activePartner?.listenerAge ?? settings.listenerAge,
            relationship: activePartner?.relationship ?? settings.relationship,
            context: activePartner?.context ?? settings.context,
            modifiers: activePartner?.modifiers ?? settings.modifiers
        )
    }

    public func diffing(against base: BangkokMessageOptions) -> BangkokMessageOptionsPatch {
        BangkokMessageOptionsPatch(
            mood: mood != base.mood ? mood : nil,
            listenerAge: listenerAge != base.listenerAge ? listenerAge : nil,
            relationship: relationship != base.relationship ? relationship : nil,
            context: context != base.context ? context : nil,
            modifiers: modifiers != base.modifiers ? modifiers : nil
        )
    }

    public static func togglingQuickModifier(_ modifier: String, in current: String) -> String {
        let trimmed = current.trimmingCharacters(in: .whitespacesAndNewlines)
        var parts = trimmed.isEmpty
            ? []
            : trimmed
                .split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        let target = modifier.lowercased()
        if let idx = parts.firstIndex(where: { $0.lowercased() == target }) {
            parts.remove(at: idx)
        } else {
            parts.append(modifier)
        }
        return parts.joined(separator: ", ")
    }

    public static func isQuickModifierActive(_ modifier: String, in current: String) -> Bool {
        let target = modifier.lowercased()
        return current
            .lowercased()
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .contains(target)
    }
}

public struct BangkokMessageOptionsPatch: Sendable, Equatable {
    public var mood: String?
    public var listenerAge: String?
    public var relationship: String?
    public var context: String?
    public var modifiers: String?

    public init(
        mood: String? = nil,
        listenerAge: String? = nil,
        relationship: String? = nil,
        context: String? = nil,
        modifiers: String? = nil
    ) {
        self.mood = mood
        self.listenerAge = listenerAge
        self.relationship = relationship
        self.context = context
        self.modifiers = modifiers
    }

    public var isEmpty: Bool {
        mood == nil && listenerAge == nil && relationship == nil && context == nil && modifiers == nil
    }

    public func applying(to base: BangkokMessageOptions) -> BangkokMessageOptions {
        BangkokMessageOptions(
            mood: mood ?? base.mood,
            listenerAge: listenerAge ?? base.listenerAge,
            relationship: relationship ?? base.relationship,
            context: context ?? base.context,
            modifiers: modifiers ?? base.modifiers
        )
    }
}

public struct BangkokTranslationSettingsSignature: Sendable, Equatable {
    public let value: String

    public init(
        request: BangkokTranslateRequestDTO,
        selectedPartnerId: Int?,
        activePartner: BangkokPartnerProfileDTO?,
        glossary: [BangkokGlossaryTermDTO]
    ) {
        let sortedValues = (activePartner?.values ?? [:])
            .sorted { $0.key < $1.key }
            .map { "\($0.key)=\($0.value)" }
            .joined(separator: "|")
        let partnerGlossary = glossary
            .filter { activePartner != nil && $0.partnerId == activePartner?.id }
            .sorted { $0.id < $1.id }
            .map { "\($0.id):\($0.termEn)->\($0.termTh):\($0.direction)" }
            .joined(separator: "|")
        let effectiveSelected = selectedPartnerId ?? bangkokAnyonePartnerId
        self.value = [
            request.direction,
            request.mood,
            request.listenerAge,
            request.relationship,
            request.model,
            request.backTranslationModel ?? "",
            request.reasoningEffort ?? "",
            request.maxOutputTokens.map(String.init) ?? "",
            request.context,
            request.modifiers,
            String(effectiveSelected),
            sortedValues,
            partnerGlossary,
        ].joined(separator: "\u{1F}")
    }
}
