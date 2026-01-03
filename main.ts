import { App, Plugin, PluginSettingTab, Setting, TFile, Notice, normalizePath, TFolder } from 'obsidian';
import { Lunar, Solar } from 'lunar-javascript';
// moment is globally available in Obsidian
declare var moment: any;

interface ReminderSettings {
    reminderDocPath: string;
    dailyNoteFolder: string;
    triggerTime: string; // HH:mm
    lastCheckDate: string; // YYYY-MM-DD
    insertHeader: string;
}

const DEFAULT_SETTINGS: ReminderSettings = {
    reminderDocPath: 'antitest/备忘日期.md',
    dailyNoteFolder: 'journals',
    triggerTime: '06:00',
    lastCheckDate: '',
    insertHeader: '## 📅 今日提醒'
}

export default class DailyRemindersPlugin extends Plugin {
    settings: ReminderSettings;
    checkInterval: number;

    async onload() {
        await this.loadSettings();
        this.addSettingTab(new DailyRemindersSettingTab(this.app, this));

        this.app.workspace.onLayoutReady(() => {
            // Check immediately on startup
            this.checkReminders();

            // Check periodically
            this.checkInterval = window.setInterval(() => {
                this.checkTimeTrigger();
            }, 60 * 1000);
        });

        this.addCommand({
            id: 'check-reminders-manual',
            name: 'Check Reminders Now',
            callback: () => {
                this.checkReminders(true);
            }
        });
    }

    onunload() {
        window.clearInterval(this.checkInterval);
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    checkTimeTrigger() {
        const now = moment();
        const trigger = moment(this.settings.triggerTime, "HH:mm");
        const todayStr = now.format("YYYY-MM-DD");

        if (this.settings.lastCheckDate === todayStr) return;

        if (now.hour() === trigger.hour() && now.minute() === trigger.minute()) {
            this.checkReminders();
        }
    }

    async checkReminders(force = false) {
        const todayStr = moment().format("YYYY-MM-DD");
        if (!force && this.settings.lastCheckDate === todayStr) {
            return;
        }

        const file = this.app.vault.getAbstractFileByPath(this.settings.reminderDocPath);
        if (!(file instanceof TFile)) {
            if (force) new Notice(`未找到备忘文件: ${this.settings.reminderDocPath}`);
            return;
        }

        const content = await this.app.vault.read(file);
        const matches = this.parseReminders(content); // Returns list of reminder messages

        if (matches.length > 0) {
            await this.insertIntoDailyNote(matches);
            if (force) new Notice(`已插入 ${matches.length} 条提醒。`);
        } else {
            // Even if no matches, we insert a record to show it ran
            await this.insertIntoDailyNote([]);
            if (force) new Notice("今天没有提醒事项。");
        }

        if (!force) {
            this.settings.lastCheckDate = todayStr;
            await this.saveSettings();
        }
    }

    parseReminders(content: string): string[] {
        const lines = content.split('\n');
        const results: string[] = [];
        const today = moment().startOf('day');

        for (let line of lines) {
            line = line.trim();
            if (!line || line.startsWith('---') || line.startsWith('#')) continue;

            // Remove markdown list chars if present at start
            const cleanLine = line.replace(/^[-*]\s+/, '');

            const parts = cleanLine.split('|').map(s => s.trim());
            if (parts.length < 4) continue;

            const [eventName, type, datePattern, ruleStr] = parts;

            const daysDiff = this.calculateDaysDiff(type, datePattern, today);
            if (daysDiff === null) continue;

            const ruleMatched = this.checkRuleMatch(ruleStr, daysDiff);
            if (ruleMatched) {
                // Determine message. 
                // If diff is 0, "Today". If diff > 0, "In X days".
                let timeDesc = daysDiff === 0 ? "今天" : `${daysDiff}天后`;
                results.push(`${eventName} (${timeDesc})`);
            }
        }
        return results;
    }

    // Returns number of days until the NEXT occurrence (0 if today)
    // Returns null if parsing fail
    calculateDaysDiff(type: string, pattern: string, today: moment.Moment): number | null {
        try {
            if (type === '公历') {
                return this.getNextSolarDiff(pattern, today);
            } else if (type === '农历') {
                return this.getNextLunarDiff(pattern, today);
            }
        } catch (e) {
            console.error(e);
            return null;
        }
        return null;
    }

    getNextSolarDiff(pattern: string, today: moment.Moment): number | null {
        // Supported: "每月15日", "每年X月Y日", "2023-01-01"
        const currentYear = today.year();
        const currentMonth = today.month() + 1; // 1-12
        const currentDay = today.date();

        let targetDate: moment.Moment | null = null;

        // Match "每月XD"
        const monthlyMatch = pattern.match(/每月(\d+)日?/);
        if (monthlyMatch) {
            const day = parseInt(monthlyMatch[1]);
            // If today is before or on the day
            if (currentDay <= day) {
                targetDate = moment(`${currentYear}-${currentMonth}-${day}`, "YYYY-MM-DD");
            } else {
                targetDate = moment(`${currentYear}-${currentMonth}-${day}`, "YYYY-MM-DD").add(1, 'month');
            }
        }
        // Match "每年X月YD"
        else if (pattern.match(/每年/)) {
            // Very basic parser, assumes "每年5月1日" format
            const m = pattern.match(/(\d+)月(\d+)日/);
            if (m) {
                const month = parseInt(m[1]);
                const day = parseInt(m[2]);
                targetDate = moment(`${currentYear}-${month}-${day}`, "YYYY-MM-DD");
                if (targetDate.isBefore(today)) {
                    targetDate.add(1, 'year');
                }
            }
        }
        // Specific date "2023-12-19"
        else {
            const manual = moment(pattern, ["YYYY-MM-DD", "YYYY/MM/DD"], true);
            if (manual.isValid()) {
                if (manual.isSameOrAfter(today)) {
                    targetDate = manual;
                } else {
                    return null; // Passed
                }
            }
        }

        if (targetDate && targetDate.isValid()) {
            return targetDate.diff(today, 'days');
        }
        return null;
    }

    getNextLunarDiff(pattern: string, today: moment.Moment): number | null {
        // Pattern: "五月初五", "正月十五"
        // Convert pattern to lunar month/day
        const { lMonth, lDay } = this.parseLunarString(pattern);
        if (!lMonth || !lDay) return null;

        const currentYear = today.year();

        // Check this year and next year
        for (let y = currentYear; y <= currentYear + 1; y++) {
            // Create lunar date
            // Note: lunar-javascript uses month 1-12 (positive). Leach month logic needed?
            // For now assuming simple non-leap reference or matching month
            // Lunar.fromYmd(lunarYear, lunarMonth, lunarDay)
            // But we don't know if 'lMonth' is leap. Usually "五月" means 5th month.
            try {
                const lunar = Lunar.fromYmd(y, lMonth, lDay);
                const solar = lunar.getSolar();
                const sDate = moment(`${solar.getYear()}-${solar.getMonth()}-${solar.getDay()}`, "YYYY-MM-DD");

                if (sDate.isSameOrAfter(today)) {
                    return sDate.diff(today, 'days');
                }
            } catch (e) {
                // Invalid date in this lunar year (e.g. 30th day in a 29-day month)
                continue;
            }
        }
        return null;
    }

    parseLunarString(str: string): { lMonth: number, lDay: number } {
        // Map Chinese to number
        // Months: 正/一 -> 1, ..., 腊/十二 -> 12
        // Days: 初一 -> 1 ...

        const monthMap: Record<string, number> = {
            '正': 1, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '冬': 11, '十一': 11, '腊': 12, '十二': 12
        };
        const dayPrefixMap: Record<string, number> = {
            '初': 0, '十': 10, '廿': 20, '二十': 20, '卅': 30, '三十': 30
        };
        const digitMap: Record<string, number> = {
            '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10
        };
        // Special '20' = '二十' or '20' = '廿'? usually 20 is '二十' if followed by nothing? 
        // '二十' is 20. '二十一' is 21.

        let month = 0, day = 0;

        // Naive split by '月'
        const parts = str.split('月');
        if (parts.length === 2) {
            let mStr = parts[0].trim();
            let dStr = parts[1].trim();

            // Parse Month
            if (monthMap[mStr]) month = monthMap[mStr];

            // Parse Day
            if (dStr.length >= 1) {
                // Check prefix
                let prefix = dStr[0];
                let suffix = dStr.substring(1);

                if (dayPrefixMap[prefix] !== undefined) {
                    day += dayPrefixMap[prefix];
                    if (suffix && digitMap[suffix]) {
                        day += digitMap[suffix];
                    } else if (prefix === '十' && !suffix) {
                        // '十' can be 10 if used alone, but usually '初十'. 
                        // But '十' prefix map is 10. '十' + empty = 10? No, '初十' -> 0+10. 
                        // '十' -> 10 + 0? '十' is special. 
                        // If string is exactly "十", it is 10.
                    }
                    // Fix '二十' -> 20, '三十' -> 30
                    if ((prefix === '二十' || prefix === '三十' || prefix === '廿' || prefix === '卅') && !suffix) {
                        // already added
                    }
                } else if (dStr === '十') {
                    day = 10;
                } else if (digitMap[dStr]) {
                    // e.g. "五" -> 5? Rare. usually 初五
                    day = digitMap[dStr];
                }

                // Special case for '十五', 'xx'
                if (day === 0) {
                    // Try strict match
                    if (dStr === '十五') day = 15; // covered by 十+五
                }
            }
        }

        return { lMonth: month, lDay: day };
    }

    checkRuleMatch(rule: string, diff: number): boolean {
        // Rules: "前1天", "当日", "前2天"
        // Also supports combinations "+": "前1天+当日"
        const subRules = rule.split('+').map(s => s.trim());

        for (const r of subRules) {
            if (r.includes('当日')) {
                if (diff === 0) return true;
            } else if (r.match(/前(\d+)天/)) {
                const m = r.match(/前(\d+)天/);
                if (m) {
                    const days = parseInt(m[1]);
                    if (diff === days) return true;
                }
            }
        }
        return false;
    }

    async insertIntoDailyNote(reminders: string[]) {
        const todayStr = moment().format("YYYY-MM-DD");
        // Look for existing file
        // Search in all vault matching name
        let file: TFile | null = null;
        const allFiles = this.app.vault.getFiles();
        file = allFiles.find(f => f.name === `${todayStr}.md`) || null;

        if (!file) {
            // Create in configured folder
            let folderPath = this.settings.dailyNoteFolder;
            if (!folderPath) folderPath = '/';
            // ensure folder exists
            if (folderPath !== '/' && !this.app.vault.getAbstractFileByPath(folderPath)) {
                await this.app.vault.createFolder(folderPath);
            }

            const path = normalizePath(`${folderPath}/${todayStr}.md`);
            file = await this.app.vault.create(path, "");
        }

        // Append content
        const text = await this.app.vault.read(file);

        const header = this.settings.insertHeader;
        let finalContent = text;
        const hasHeader = text.includes(header);

        // Case: No reminders
        if (reminders.length === 0) {
            const noReminderMsg = "今日无重要事项需要提醒。";
            if (text.includes(noReminderMsg)) return; // Already present

            if (!hasHeader) {
                finalContent += `\n\n${header}\n${noReminderMsg}`;
            } else {
                finalContent += `\n${noReminderMsg}`;
            }
            await this.app.vault.modify(file, finalContent);
            return;
        }

        // Case: Has reminders
        const newReminders = reminders.filter(r => !text.includes(r.split(' ')[0])); // Check by event name

        if (newReminders.length === 0) return; // All present

        const block = newReminders.map(r => `- [ ] ${r}`).join('\n');

        if (!hasHeader) {
            finalContent += `\n\n${header}\n${block}`;
        } else {
            finalContent += `\n${block}`;
        }

        await this.app.vault.modify(file, finalContent);
    }
}

class DailyRemindersSettingTab extends PluginSettingTab {
    plugin: DailyRemindersPlugin;

    constructor(app: App, plugin: DailyRemindersPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl('h2', { text: 'Daily Reminders Settings' });

        new Setting(containerEl)
            .setName('备忘录文件路径')
            .setDesc('相对于库根目录的路径，例如: antitest/备忘日期.md')
            .addText(text => text
                .setPlaceholder('path/to/doc.md')
                .setValue(this.plugin.settings.reminderDocPath)
                .onChange(async (value) => {
                    this.plugin.settings.reminderDocPath = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('日记文件夹')
            .setDesc('新建日记时的默认文件夹')
            .addText(text => text
                .setValue(this.plugin.settings.dailyNoteFolder)
                .onChange(async (value) => {
                    this.plugin.settings.dailyNoteFolder = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('触发时间')
            .setDesc('每天自动检查的时间 (HH:mm)')
            .addText(text => text
                .setValue(this.plugin.settings.triggerTime)
                .onChange(async (value) => {
                    this.plugin.settings.triggerTime = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('插入标题')
            .setDesc('提醒事项列表的标题')
            .addText(text => text
                .setValue(this.plugin.settings.insertHeader)
                .onChange(async (value) => {
                    this.plugin.settings.insertHeader = value;
                    await this.plugin.saveSettings();
                }));
    }
}
