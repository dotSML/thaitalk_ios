import Foundation
import Testing
@testable import KhuuCore

@Suite("Thai social register audit parity")
struct RegisterAuditTests {
    private func audit(
        _ text: String,
        gender: SpeakerGender,
        preset: RelationshipPreset?,
        register: ThaiSpeechRegister = .polite,
        particle: ThaiPoliteParticle = .none
    ) -> [RegisterAuditFinding] {
        RegisterAudit.audit(RegisterAuditInput(
            thaiText: text,
            speakerGender: gender,
            relationshipPreset: preset,
            register: register,
            politeParticle: particle
        ))
    }

    @Test("Parity vector 1: male service polite khrap is clean")
    func vector1() {
        let findings = audit("ขอบคุณครับ", gender: .male, preset: .service, register: .polite, particle: .khrap)
        #expect(findings == [])
        #expect(RegisterAudit.isClean(RegisterAuditInput(
            thaiText: "ขอบคุณครับ",
            speakerGender: .male,
            relationshipPreset: .service,
            register: .polite,
            politeParticle: .khrap
        )))
    }

    @Test("Parity vector 2: male using female particle")
    func vector2() {
        let findings = audit("ขอบคุณค่ะ", gender: .male, preset: .service, register: .polite, particle: .none)
        #expect(findings == [
            RegisterAuditFinding(issue: .maleFemaleParticle, token: "ขอบคุณค่ะ", offset: 0)
        ])
    }

    @Test("Parity vector 3: female elder using male particle")
    func vector3() {
        let findings = audit("สบายดีไหมครับ", gender: .female, preset: .elder, register: .polite, particle: .none)
        #expect(findings == [
            RegisterAuditFinding(issue: .femaleMaleParticle, token: "สบายดีไหมครับ", offset: 0)
        ])
    }

    @Test("Parity vector 4: elder sentence missing polite ending")
    func vector4() {
        let findings = audit("ไปกินข้าวกัน", gender: .male, preset: .elder, register: .polite, particle: .khrap)
        #expect(findings == [
            RegisterAuditFinding(issue: .missingPoliteEnding, token: "ไปกินข้าวกัน", offset: 0)
        ])
    }

    @Test("Parity vector 5: elder sentence with soft particle but no polite ending")
    func vector5() {
        let findings = audit("ไปกินข้าวกันนะ", gender: .male, preset: .elder, register: .polite, particle: .khrap)
        #expect(findings == [
            RegisterAuditFinding(issue: .missingPoliteEnding, token: "ไปกินข้าวกันนะ", offset: 0)
        ])
    }

    @Test("Parity vector 6: bare particle exempt via trivial-sentence rule")
    func vector6() {
        let findings = audit("ครับ", gender: .male, preset: .elder, register: .polite, particle: .khrap)
        #expect(findings == [])
    }

    @Test("Parity vector 7: mixed gender particles")
    func vector7() {
        let findings = audit("ได้เลยค่ะ ครับ", gender: .neutral, preset: .friend, register: .casual, particle: .none)
        #expect(findings == [
            RegisterAuditFinding(issue: .mixedGenderParticles, token: "ครับ", offset: 10)
        ])
    }

    @Test("Parity vector 8: partner preset requires no polite ending")
    func vector8() {
        let findings = audit("ไปไหนมา", gender: .female, preset: .partner, register: .casual, particle: .none)
        #expect(findings == [])
    }

    @Test("Parity vector 9: elder missing polite ending plus intimate particle")
    func vector9() {
        let findings = audit("มากินข้าวด้วยกันจ๊ะ", gender: .female, preset: .elder, register: .polite, particle: .none)
        #expect(findings == [
            RegisterAuditFinding(issue: .missingPoliteEnding, token: "มากินข้าวด้วยกันจ๊ะ", offset: 0),
            RegisterAuditFinding(issue: .intimateParticleInFormalPreset, token: "มากินข้าวด้วยกันจ๊ะ", offset: 0)
        ])
    }

    @Test("Parity vector 10: nil preset never flags")
    func vector10() {
        for gender in SpeakerGender.allCases {
            let findings = audit("ไปไหนมา", gender: gender, preset: nil, register: .casual, particle: .none)
            #expect(findings == [])
        }
    }

    @Test("Neutral speaker explicit particle mismatch")
    func neutralParticleMismatch() {
        let findings = audit("ขอบคุณมากครับ", gender: .neutral, preset: .service, register: .polite, particle: .kha)
        #expect(findings == [
            RegisterAuditFinding(issue: .politeParticleMismatch, token: "ขอบคุณมากครับ", offset: 0)
        ])
    }

    @Test("Service casual register skips missing polite ending")
    func serviceCasualSkipsEnding() {
        let findings = audit("ไปกินข้าวกัน", gender: .male, preset: .service, register: .casual, particle: .khrap)
        #expect(findings == [])
    }

    @Test("Token offsets count UTF-16 code units across non-BMP emoji surrogates")
    func offsetsCountUTF16CodeUnits() {
        #expect(
            audit("😀ขอบคุณค่ะ", gender: .male, preset: .service, register: .polite, particle: .none)
                == [
                    RegisterAuditFinding(
                        issue: .maleFemaleParticle,
                        token: "ขอบคุณค่ะ",
                        offset: 2
                    )
                ]
        )
        #expect(
            audit("😀😀ครับ", gender: .female, preset: .elder, register: .polite, particle: .none)
                == [
                    RegisterAuditFinding(
                        issue: .femaleMaleParticle,
                        token: "ครับ",
                        offset: 4
                    )
                ]
        )
        #expect(
            audit("Go😀ครับ", gender: .female, preset: .elder, register: .polite, particle: .none)
                == [
                    RegisterAuditFinding(
                        issue: .femaleMaleParticle,
                        token: "ครับ",
                        offset: 4
                    )
                ]
        )
    }

    @Test("Combining marks stay inside Thai tokens and tokens are NFC-normalized")
    func combiningMarksStayAttachedAndNormalized() {
        let raw = "ขอบคุณค\u{0E48}ะ"
        let findings = audit(raw, gender: .male, preset: .service, register: .polite, particle: .none)
        // "ค่ะ" is a female-only suffix; the tone mark stays attached to the same token.
        #expect(findings.count == 1)
        #expect(findings.first?.issue == .maleFemaleParticle)
        #expect(findings.first?.offset == 0)
        #expect(findings.first?.token == raw.precomposedStringWithCanonicalMapping)

        // Marks never split a token or shift following token offsets.
        let withMark = "นะ ค\u{0E48}ะ"
        let marked = audit(withMark, gender: .male, preset: .service, register: .polite, particle: .none)
        #expect(marked == [
            RegisterAuditFinding(
                issue: .maleFemaleParticle,
                token: "ค่ะ",
                offset: 3
            )
        ])
    }

    @Test("Same-offset findings keep deterministic insertion order")
    func sameOffsetTieOrder() {
        let token = "ไปกินข้าวด้วยกันจ๊ะ"
        let findings = audit(
            token,
            gender: .male,
            preset: .elder,
            register: .casual,
            particle: .khrap
        )
        #expect(findings == [
            RegisterAuditFinding(
                issue: .missingPoliteEnding,
                token: token,
                offset: 0
            ),
            RegisterAuditFinding(
                issue: .intimateParticleInFormalPreset,
                token: token,
                offset: 0
            ),
        ])
    }

    @Test("Service formal requires polite endings while casual skips only the ending finding")
    func serviceRegisterFormalityMatrix() {
        let substituted = "ไปกินข้าวด้วยกัน"
        #expect(
            audit(substituted, gender: .male, preset: .service, register: .polite, particle: .khrap)
                == [
                    RegisterAuditFinding(
                        issue: .missingPoliteEnding,
                        token: substituted,
                        offset: 0
                    )
                ]
        )
        #expect(
            audit(substituted, gender: .male, preset: .service, register: .casual, particle: .khrap)
                == []
        )

        let intimate = "ไปกินข้าวด้วยกันจ๊ะ"
        #expect(
            audit(intimate, gender: .male, preset: .service, register: .casual, particle: .khrap)
                == [
                    RegisterAuditFinding(
                        issue: .intimateParticleInFormalPreset,
                        token: intimate,
                        offset: 0
                    )
                ]
        )
        // Elder requires a polite ending even for casual register.
        #expect(
            audit(substituted, gender: .male, preset: .elder, register: .casual, particle: .khrap)
                == [
                    RegisterAuditFinding(
                        issue: .missingPoliteEnding,
                        token: substituted,
                        offset: 0
                    )
                ]
        )
    }

    @Test("Neutral speaker with particle .none never flags a mismatch")
    func neutralNoneParticleMismatchPath() {
        for text in ["ขอบคุณครับ", "ขอบคุณค่ะ", "มากินข้าวด้วยกันจ๊ะครับ"] {
            let findings = audit(
                text,
                gender: .neutral,
                preset: .service,
                register: .polite,
                particle: .none
            )
            #expect(
                findings.allSatisfy { $0.issue != .politeParticleMismatch },
                "Unexpected mismatch for \(text): \(findings)"
            )
        }
        #expect(
            audit(
                "ขอบคุณครับ",
                gender: .neutral,
                preset: .service,
                register: .polite,
                particle: .none
            ) == []
        )
    }
}

@Suite("RelationshipPreset and PartnerProfile compatibility")
struct RelationshipPresetModelTests {
    @Test("Preset default register and particle matrix")
    func presetDefaults() {
        #expect(RelationshipPreset.partner.defaultThaiRegister == .casual)
        #expect(RelationshipPreset.friend.defaultThaiRegister == .casual)
        #expect(RelationshipPreset.elder.defaultThaiRegister == .polite)
        #expect(RelationshipPreset.service.defaultThaiRegister == .polite)

        for preset in RelationshipPreset.allCases {
            #expect(preset.defaultPoliteParticle(for: .male) == .khrap)
            #expect(preset.defaultPoliteParticle(for: .female) == .kha)
            #expect(preset.defaultPoliteParticle(for: .neutral) == nil)
            #expect(preset.id == preset.rawValue)
        }
    }

    @Test("Legacy PartnerProfile JSON without relationshipPreset decodes as nil")
    func legacyDecode() throws {
        let json = #"{"politeParticle":"khrap","register":"formal","customGlossary":{"Siam":"สยาม"}}"#
        let profile = try JSONDecoder().decode(PartnerProfile.self, from: Data(json.utf8))
        #expect(profile.politeParticle == .khrap)
        #expect(profile.register == .formal)
        #expect(profile.customGlossary == ["Siam": "สยาม"])
        #expect(profile.relationshipPreset == nil)
    }

    @Test("Unknown relationshipPreset raw string decodes as nil without throwing")
    func unknownPresetDecode() throws {
        let json = #"{"politeParticle":"kha","register":"polite","customGlossary":{},"relationshipPreset":"boss"}"#
        let profile = try JSONDecoder().decode(PartnerProfile.self, from: Data(json.utf8))
        #expect(profile.relationshipPreset == nil)
        #expect(profile.politeParticle == .kha)
        #expect(profile.register == .polite)
    }

    @Test("Non-string relationshipPreset decodes as nil without throwing")
    func nonStringPresetDecode() throws {
        let json = #"{"politeParticle":"none","register":"casual","customGlossary":{},"relationshipPreset":42}"#
        let profile = try JSONDecoder().decode(PartnerProfile.self, from: Data(json.utf8))
        #expect(profile.relationshipPreset == nil)
    }

    @Test("Encoding nil relationshipPreset omits the key")
    func encodeNilOmitsKey() throws {
        let profile = PartnerProfile(
            politeParticle: .khrap,
            register: .formal,
            customGlossary: ["Khao Soi": "ข้าวซอย"]
        )
        let data = try JSONEncoder().encode(profile)
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        #expect(object?["relationshipPreset"] == nil)
        #expect(object?.count == 3)
        let decoded = try JSONDecoder().decode(PartnerProfile.self, from: data)
        #expect(decoded == profile)
    }

    @Test("Round-trip with relationshipPreset preserves the preset")
    func roundTripWithPreset() throws {
        for preset in RelationshipPreset.allCases {
            let profile = PartnerProfile(
                politeParticle: .kha,
                register: .polite,
                customGlossary: ["hello": "สวัสดี"],
                relationshipPreset: preset
            )
            let data = try JSONEncoder().encode(profile)
            let decoded = try JSONDecoder().decode(PartnerProfile.self, from: data)
            #expect(decoded == profile)
            #expect(decoded.relationshipPreset == preset)
            let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            #expect(object?["relationshipPreset"] as? String == preset.rawValue)
        }
    }
}
