import AVFoundation
import Foundation
import Speech

/// ResearchFusion 问 AI 的原生 macOS 语音输入 helper。
/// stdin: "stop" 结束本次听写；"cancel" 立即取消。
/// stdout: 每行一个 JSON 事件。

let engine = AVAudioEngine()
var recognizer: SFSpeechRecognizer?
var request: SFSpeechAudioBufferRecognitionRequest?
var task: SFSpeechRecognitionTask?
var lastText = ""
var isRecording = false
var stopping = false
var finalized = false
var autoStopTimer: DispatchWorkItem?

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
}

func stopAudio() {
    if isRecording {
        isRecording = false
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
    request?.endAudio()
    autoStopTimer?.cancel()
}

func finish(_ text: String? = nil) {
    if finalized { return }
    finalized = true
    stopAudio()
    emit(["event": "final", "text": text ?? lastText])
    exit(0)
}

func fail(_ message: String) {
    if finalized { return }
    finalized = true
    stopAudio()
    emit(["event": "error", "message": message])
    exit(1)
}

func cancelAndExit() {
    if finalized { return }
    finalized = true
    stopAudio()
    task?.cancel()
    emit(["event": "canceled"])
    exit(0)
}

func requestStop() {
    if finalized || stopping { return }
    stopping = true
    autoStopTimer?.cancel()
    emit(["event": "status", "state": "stopping"])
    if !isRecording {
        // 可能还停在权限请求或授权阶段。此时结束，让界面退回文字输入。
        finish(isRecording ? nil : "")
        return
    }
    stopAudio()
    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
        if !finalized { finish() }
    }
}

func startRecognition() {
    if stopping {
        finish("")
        return
    }
    guard let recognizer = recognizer, recognizer.isAvailable else {
        fail("当前系统语音识别不可用，请检查语音识别权限或网络连接")
        return
    }

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    req.taskHint = .dictation
    request = req

    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
        fail("未检测到可用的麦克风输入设备")
        return
    }
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        req.append(buffer)
    }
    engine.prepare()
    do {
        try engine.start()
    } catch {
        fail("无法启动麦克风：\(error.localizedDescription)")
        return
    }
    isRecording = true
    task = recognizer.recognitionTask(with: req) { result, error in
        DispatchQueue.main.async {
            if let result = result {
                if !result.bestTranscription.formattedString.isEmpty {
                    lastText = result.bestTranscription.formattedString
                }
                emit(["event": "partial", "text": lastText])
                if result.isFinal && !finalized {
                    finish()
                    return
                }
            }
            if let error = error, !finalized {
                if stopping {
                    finish()
                } else {
                    fail("语音识别失败：\(error.localizedDescription)")
                }
            }
        }
    }
    emit(["event": "status", "state": "recording"])
    let timer = DispatchWorkItem {
        if !finalized && !stopping {
            stopping = true
            emit(["event": "status", "state": "stopping"])
            stopAudio()
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                if !finalized { finish() }
            }
        }
    }
    autoStopTimer = timer
    DispatchQueue.main.asyncAfter(deadline: .now() + 120.0, execute: timer)
}

func requestPermissionsAndStart() {
    let preferred = Locale.preferredLanguages.first ?? "en-US"
    let locale = Locale(identifier: preferred.replacingOccurrences(of: "_", with: "-"))
    recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer()
    emit(["event": "status", "state": "authorizing"])

    var speechOK = SFSpeechRecognizer.authorizationStatus() == .authorized
    var micOK = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    let group = DispatchGroup()

    if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
        group.enter()
        SFSpeechRecognizer.requestAuthorization { status in
            speechOK = status == .authorized
            group.leave()
        }
    }
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
        group.enter()
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            micOK = granted
            group.leave()
        }
    }

    group.notify(queue: .main) {
        if finalized { return }
        guard speechOK else {
            fail("语音识别权限未授予，请在系统设置 → 隐私与安全性 → 语音识别 中允许 ResearchFusion")
            return
        }
        guard micOK else {
            fail("麦克风权限未授予，请在系统设置 → 隐私与安全性 → 麦克风 中允许 ResearchFusion")
            return
        }
        startRecognition()
    }
}

// stdin 读取放到后台线程；Swift Speech 的授权/录音状态只在主队列更新。
DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine() {
        let command = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if command == "stop" {
            DispatchQueue.main.async { requestStop() }
        } else if command == "cancel" {
            DispatchQueue.main.async { cancelAndExit() }
        }
    }
    DispatchQueue.main.async {
        if !finalized { cancelAndExit() }
    }
}

requestPermissionsAndStart()
dispatchMain()
