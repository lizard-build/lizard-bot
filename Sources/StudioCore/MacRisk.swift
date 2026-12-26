import Foundation

/// What an agent may want on the Mac that can't be undone: the reason to ask first, or nil.
///
/// The Mac app's "Ask only before what can't be undone" goes by this. It reads the words of a
/// command, so it is a stop for mistakes and not a wall: a script file or an unusual spelling
/// gets past it. Everyday work must not match: an ask nobody needs teaches people to press Allow.
public enum MacRisk {
    /// A zsh command.
    public static func shell(_ command: String) -> String? {
        if deletesFiles(command) { return "deletes files" }
        for rule in rules where found(rule.pattern, command) { return rule.reason }
        // The script is in the command: osascript -e '…', or a heredoc.
        return found(osascript, command) ? script(command) : nil
    }

    /// AppleScript, or JavaScript for Automation.
    public static func script(_ text: String) -> String? {
        if found(scriptWords, text) { return "sends, deletes or buys something" }
        guard found(shellInScript, text) else { return nil }
        if deletesFiles(text) { return "deletes files" }
        return rules.first { found($0.pattern, text) }?.reason
    }

    // MARK: rules

    /// Where a command's name can start: also after xargs, -exec and an opening quote.
    private static let start = #"(?:^|[\s;&|(`$'"])"#

    private static let rules: [(reason: String, pattern: NSRegularExpression)] = [
        ("runs as administrator", start + #"(?:sudo|su|doas)(?=\s|$)"#),
        ("deletes files", start + #"(?:srm|shred|unlink|trash|truncate)\s|\bfind\b[^;&|]*-(?:delete\b|exec\s+rm\b)|\bmv\b[^;&|\n]*(?:\.Trash|/dev/null)"#),
        ("erases a disk or a backup", start + #"(?:mkfs|newfs_\w+)\b|"# + start + #"dd\s[^;&|\n]*\bof=|\bdiskutil\s+(?:erase|partition|reformat|secureErase|zeroDisk|randomDisk|apfs\s+(?:delete|erase))|\btmutil\s+delete"#),
        ("opens your keychain", start + #"security\s+(?:find-(?:generic|internet)-password|dump-keychain|export|unlock-keychain|delete-\S+|add-trusted-cert|set-\S+)"#),
        ("shuts the Mac down", #"(?:^|[;&|(\n])\s*(?:shutdown|reboot|halt)(?=\s|$)"#),
        ("throws away work in git", #"\bgit\b[^;&|\n]*\s(?:push\b[^;&|\n]*\s(?:--force\S*|-f|--delete|-d|--mirror|\+\S+)|reset\s[^;&|\n]*--hard|clean\s+-\w*f)"#),
        ("runs a script from the internet", #"\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b"#),
        ("changes system files", #">\s*/(?:etc|System|Library|usr)/"#),
        // Lizard Crew's own settings too: an agent must not switch these asks off by itself.
        ("changes an app's settings", #"\bdefaults\s+(?:-\S+\s+)*(?:delete|import)\b|\bdefaults\b[^;&|\n]*\bwrite\b[^;&|\n]*build\.lizard\.bot"#),
    ].map { ($0.0, regex($0.1)) }

    private static let osascript = regex(start + #"osascript(?=\s|$)"#)
    private static let shellInScript = regex(#"do\s*shell\s*script"#, .caseInsensitive)
    private static let scriptWords = regex(
        #"\b(?:delete|send|empty\s+(?:the\s+)?trash|erase|purchase|buy|pay|log\s*out|shut\s*down|restart|move\s+.+\s+to\s+(?:the\s+)?trash)\b"#,
        .caseInsensitive)

    private static let rm = regex(start + #"rm(\s[^;&|\n)]*|$)"#)
    private static let temporary = regex(#"^["']?(?:(?:/private)?/tmp/|(?:/private)?/var/folders/|\$\{?TMPDIR\}?/)[^/.]"#)
    private static let redirect = regex(#"^\d?>"#)

    /// An rm, unless everything it names is in a temporary folder.
    private static func deletesFiles(_ text: String) -> Bool {
        let whole = NSRange(text.startIndex..., in: text)
        return rm.matches(in: text, range: whole).contains { match in
            guard let range = Range(match.range(at: 1), in: text) else { return true }
            let paths = text[range].split(whereSeparator: \.isWhitespace).map(String.init)
                .filter { !$0.hasPrefix("-") && !found(redirect, $0) }
            return paths.isEmpty || paths.contains { path in
                !found(temporary, path) || ["..", "$(", "`"].contains { path.contains($0) }
            }
        }
    }

    private static func regex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    private static func found(_ re: NSRegularExpression, _ text: String) -> Bool {
        re.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }
}
