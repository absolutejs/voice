import Foundation
import CryptoKit
import DeviceCheck
import AVFoundation

@available(iOS 15.0, *)
public enum VoiceCapture {
    public enum Failure: Error { case unavailable }
    private static func service() throws -> DCAppAttestService {
        guard DCAppAttestService.shared.isSupported,
              AVAudioSession.sharedInstance().recordPermission == .granted else { throw Failure.unavailable }
        return DCAppAttestService.shared
    }
    public static func enroll(challenge: String) async throws -> (keyId: String, attestation: String) {
        let app = try service()
        let key = try await app.generateKey()
        let data = try await app.attestKey(key, clientDataHash: Data(SHA256.hash(data: Data(challenge.utf8))))
        return (key, data.base64EncodedString())
    }
    public static func prove(keyId: String, challenge: String) async throws -> String {
        let app = try service()
        let proof = try await app.generateAssertion(keyId, clientDataHash: Data(SHA256.hash(data: Data(challenge.utf8))))
        _ = try service()
        return proof.base64EncodedString()
    }
}
