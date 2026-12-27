import SwiftUI
import UIKit

/// Shared visual tokens for the iOS interface. The values mirror the Notion
/// design tokens used by the desktop app, including a light/dark pair for
/// every semantic colour.
enum RFTheme {
    static let accent = Color(rfLight: 0x5645D4, rfDark: 0x9B8CF5)
    static let onAccent = Color(rfLight: 0xFFFFFF, rfDark: 0x1A1A1A)

    static let success = Color(rfLight: 0x1AAE39, rfDark: 0x38D36F)
    static let warning = Color(rfLight: 0xDD5B00, rfDark: 0xFF9F45)
    static let error = Color(rfLight: 0xE03131, rfDark: 0xFF6B6B)
    static let link = Color(rfLight: 0x0075DE, rfDark: 0x69B7FF)

    static let canvas = Color(rfLight: 0xFFFFFF, rfDark: 0x191919)
    static let surface = Color(rfLight: 0xF6F5F4, rfDark: 0x202020)
    static let surfaceSoft = Color(rfLight: 0xFAFAF9, rfDark: 0x242424)
    static let fill = Color(rfLight: 0xF0EEEC, rfDark: 0x2A2A2A)
    static let hairline = Color(rfLight: 0xE5E3DF, rfDark: 0x343434)
    static let hairlineStrong = Color(rfLight: 0xC8C4BE, rfDark: 0x4A4A4A)
    static let ink = Color(rfLight: 0x1A1A1A, rfDark: 0xF5F5F7)
    static let inkSecondary = Color(rfLight: 0x5D5B54, rfDark: 0xB4B2AD)
    static let inkTertiary = Color(rfLight: 0x72706A, rfDark: 0x8F8D87)

    enum Radius {
        static let xs: CGFloat = 4
        static let sm: CGFloat = 6
        static let md: CGFloat = 8
        static let lg: CGFloat = 12
        static let xl: CGFloat = 16
        static let xxl: CGFloat = 20
        static let xxxl: CGFloat = 24
    }

    enum Space {
        static let xxs: CGFloat = 4
        static let xs: CGFloat = 8
        static let sm: CGFloat = 12
        static let md: CGFloat = 16
        static let lg: CGFloat = 20
        static let xl: CGFloat = 24
        static let xxl: CGFloat = 32
        static let xxxl: CGFloat = 40
    }

    enum Typography {
        static let pageTitle = Font.system(size: 28, weight: .semibold)
        static let sectionTitle = Font.system(size: 22, weight: .semibold)
        static let cardTitle = Font.system(size: 16, weight: .semibold)
        static let body = Font.system(size: 15, weight: .regular)
        static let bodySmall = Font.system(size: 14, weight: .regular)
        static let caption = Font.system(size: 12, weight: .regular)
        static let captionStrong = Font.system(size: 12, weight: .semibold)
    }
}

/// Used for the main affirmative action in a view.
struct RFPrimaryButtonStyle: ButtonStyle {
    var compact = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 13 : 15, weight: .semibold))
            .foregroundStyle(RFTheme.onAccent)
            .padding(.horizontal, compact ? 14 : 18)
            .padding(.vertical, compact ? 8 : 10)
            .frame(minHeight: 44)
            .background(
                RFTheme.accent.opacity(configuration.isPressed ? 0.82 : 1),
                in: RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous)
            )
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
    }
}

/// Secondary actions keep the accent as text/icon colour with a quiet fill.
struct RFGhostButtonStyle: ButtonStyle {
    var compact = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 13 : 15, weight: .medium))
            .foregroundStyle(RFTheme.accent)
            .padding(.horizontal, compact ? 14 : 18)
            .padding(.vertical, compact ? 8 : 10)
            .frame(minHeight: 44)
            .background(
                RFTheme.surface.opacity(configuration.isPressed ? 0.72 : 1),
                in: RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous)
                    .stroke(RFTheme.hairline, lineWidth: 1)
            )
    }
}

private extension Color {
    init(rfLight: UInt32, rfDark: UInt32) {
        self.init(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? rfDark : rfLight
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: 1
            )
        })
    }
}
