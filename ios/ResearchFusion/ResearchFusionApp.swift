import SwiftUI

@main
struct ResearchFusionApp: App {
    @StateObject private var store = LibraryStore()
    @AppStorage("rf.appearance") private var appearance = "system"
    @Environment(\.scenePhase) private var scenePhase

    private var colorScheme: ColorScheme? {
        switch appearance {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }

    init() {
        TablerIcons.registerFont()
    }

    var body: some Scene {
        WindowGroup {
            HomeView()
                .environmentObject(store)
                .preferredColorScheme(colorScheme)
                .tint(Color(red: 0.43, green: 0.16, blue: 0.58))
                .task {
                    ReaderWebRuntime.warmUp()
                    store.startAutoSyncScheduler()
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active { store.autoSyncBecameActive() }
                }
        }
    }
}
