import AVFoundation
import Speech

/// AI 问答的语音提问（v0.6.6）：按住/点按开始说话，实时转写成文字；
/// 结束后由调用方把最终文本填入输入框，用户确认后发送。
/// 权限链：SFSpeechRecognizer 授权 + 麦克风授权，任一被拒都在 errorMessage 中说明。
@MainActor
final class VoiceInputController: ObservableObject {
    @Published private(set) var isRecording = false
    /// 实时转写（含部分结果）；调用方可据此在输入框中预览。
    @Published private(set) var transcript = ""
    @Published var errorMessage: String?

    private var audioEngine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    /// 优先中文识别；设备无中文模型时退回系统默认区域。
    /// 可选：无参初始化器同样可失败，设备完全无识别器时为 nil（使用时解包）。
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer()

    /// 点按切换：未录音 → 申请权限并开始；录音中 → 结束并保留最终文本。
    func toggle() {
        if isRecording {
            stop()
        } else {
            start()
        }
    }

    func start() {
        guard !isRecording else { return }
        errorMessage = nil
        transcript = ""
        Task { await beginAfterAuthorization() }
    }

    /// 结束识别，返回最终文本（去除首尾空白）；录音中也安全调用。
    @discardableResult
    func stop() -> String {
        audioEngine?.stop()
        audioEngine?.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        audioEngine = nil
        request = nil
        isRecording = false
        return transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func beginAfterAuthorization() async {
        let speechStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard speechStatus == .authorized else {
            errorMessage = "语音识别未授权。请在系统「设置 → ResearchFusion」中允许语音识别。"
            return
        }
        let micGranted = await AVAudioApplication.requestRecordPermission()
        guard micGranted else {
            errorMessage = "麦克风未授权。请在系统「设置 → ResearchFusion」中允许麦克风。"
            return
        }
        // v0.6.9：recognizer 是可选（无参初始化器同样可失败），此处一次完成解包与可用性检查
        guard let recognizer, recognizer.isAvailable else {
            errorMessage = "当前设备暂不支持语音识别，请稍后再试。"
            return
        }
        do {
            try beginCapture(recognizer: recognizer)
        } catch {
            errorMessage = "无法开始录音：\(error.localizedDescription)"
        }
    }

    private func beginCapture(recognizer: SFSpeechRecognizer) throws {
        recognitionTask?.cancel()
        recognitionTask = nil

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: .duckOthers)
        try session.setActive(true, options: .notifyOthersOnDeactivation)

        let engine = AVAudioEngine()
        let request = SFSpeechAudioBufferRecognitionRequest()
        // 边录边出部分结果；服务器识别可用时优先准确度，不强求设备端
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = false

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
        engine.prepare()
        try engine.start()

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let result {
                    self.transcript = result.bestTranscription.formattedString
                    if result.isFinal {
                        self.stop()
                    }
                }
                if let error, self.isRecording {
                    self.stop()
                    if self.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        self.errorMessage = "语音识别失败：\(error.localizedDescription)"
                    }
                }
            }
        }

        self.audioEngine = engine
        self.request = request
        isRecording = true
    }
}
