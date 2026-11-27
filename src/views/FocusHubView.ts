import { msg } from "@lingui/core/macro";
import { ItemView, Menu, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import type TaskNotesPlugin from "../main";
import { uiData } from "../i18n/dataText";
import { uiText } from "../i18n/runtime";
import {
	EVENT_DATA_CHANGED,
	EVENT_DATE_CHANGED,
	EVENT_TASK_DELETED,
	EVENT_TASK_UPDATED,
	FOCUSHUB_VIEW_TYPE,
	type TaskInfo,
} from "../types";
import {
	combineDateAndTime,
	getDatePart,
	getTimePart,
	getTodayString,
	parseDateToLocal,
} from "../utils/dateUtils";
import { getProjectDisplayName } from "../utils/linkUtils";
import { isTaskInstanceCompleted } from "../utils/taskInstanceStatus";
import { showConfirmationModal } from "../modals/ConfirmationModal";
import { DateTimePickerModal } from "../modals/DateTimePickerModal";
import { TaskEditModal } from "../modals/TaskEditModal";
import { ProjectSelectModal } from "../modals/ProjectSelectModal";
import { addTaskToProject } from "../services/taskRelationshipActions";
import { showToast } from "../ui/kit/toast";
import { deleteNotesWithUndo } from "../ui/noteDeletion";
import { createTaskNotesLogger } from "../utils/tasknotesLogger";

const focushubLogger = createTaskNotesLogger({ tag: "Views/FocusHubView" });
const deleteTaskMessage = msg({
	message: "Delete task",
	context: "modals.taskEdit.deleteConfirmation.title",
});

/**
 * Today is a date view: membership comes from scheduled/due dates, not a
 * separate commitment field. focus_order is only an optional manual order
 * within a Today group.
 */
const FOCUSHUB_ORDER_FIELD = "focus_order";

interface FocusMeta {
	order: number | null;
}

interface FocusGroup {
	key: string;
	label: string;
	tasks: TaskInfo[];
}

interface TodayGroupInfo {
	key: string;
	label: string;
	rank: number;
}

interface DueDescription {
	label: string;
	className: string;
}

function readFocusMeta(frontmatter: Record<string, unknown> | undefined): FocusMeta {
	const rawOrder = frontmatter?.[FOCUSHUB_ORDER_FIELD];
	let order: number | null = null;
	if (typeof rawOrder === "number" && Number.isFinite(rawOrder)) {
		order = rawOrder;
	} else if (typeof rawOrder === "string" && rawOrder.trim().length > 0) {
		const candidate = Number(rawOrder);
		if (Number.isFinite(candidate)) order = candidate;
	}
	return { order };
}

function priorityLabel(value: string): string {
	const labels: Record<string, string> = {
		none: "无",
		low: "低",
		normal: "中",
		high: "高",
		urgent: "紧急",
		highest: "最高",
	};
	return labels[value] ?? value;
}

function statusLabel(value: string): string {
	const labels: Record<string, string> = {
		none: "无",
		open: "待办",
		"in-progress": "进行中",
		done: "已完成",
		cancelled: "已取消",
	};
	return labels[value] ?? value;
}

function weekdayLabel(date: Date): string {
	return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][date.getDay()] ?? "";
}

function monthDayLabel(date: Date): string {
	return date.toLocaleDateString("zh-CN", { month: "long", day: "numeric" });
}

export class FocusHubView extends ItemView {
	private plugin: TaskNotesPlugin;
	private tasks: TaskInfo[] = [];
	private meta = new Map<string, FocusMeta>();
	private selectedTaskId: string | null = null;
	private readonly deletingTaskPaths = new Set<string>();
	private quickAddDraft = "";
	private quickAddInputEl: HTMLInputElement | null = null;
	private quickAddToToday = true;
	private quickAddBusy = false;
	private focusQuickAddOnRender = false;
	private refreshTimer: number | null = null;
	private refreshGeneration = 0;
	private isClosed = false;
	private isReordering = false;
	private draggedTaskId: string | null = null;
	private draggedGroupKey: string | null = null;
	private today = getTodayString();
	private mainScrollEl: HTMLElement | null = null;
	private drawerEl: HTMLElement | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: TaskNotesPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return FOCUSHUB_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "FocusHub";
	}

	getIcon(): string {
		return "layout-dashboard";
	}

	async onOpen(): Promise<void> {
		this.isClosed = false;
		await this.plugin.onReady();
		this.contentEl.empty();
		this.contentEl.addClass("tasknotes-plugin");
		this.contentEl.addClass("focushub-view");

		this.registerEvent(
			this.plugin.emitter.on(EVENT_TASK_UPDATED, () => this.scheduleRefresh())
		);
		this.registerEvent(
			this.plugin.emitter.on(EVENT_TASK_DELETED, () => this.scheduleRefresh())
		);
		this.registerEvent(
			this.plugin.emitter.on(EVENT_DATA_CHANGED, () => this.scheduleRefresh())
		);
		this.registerEvent(
			this.plugin.emitter.on(EVENT_DATE_CHANGED, () => {
				this.today = getTodayString();
				void this.refresh();
			})
		);
		this.registerDomEvent(this.containerEl.ownerDocument, "keydown", (event) => {
			if (event.key !== "Escape" || !this.selectedTaskId) return;
			const active = this.containerEl.ownerDocument.activeElement;
			if (!active || !this.containerEl.contains(active)) return;
			const target = event.target as HTMLElement | null;
			if (target?.closest(".fh-drawer-title")) return;
			this.selectedTaskId = null;
			this.render();
		});

		this.plugin.cacheManager.initialize();
		await this.refresh();
	}

	async onClose(): Promise<void> {
		this.isClosed = true;
		this.refreshGeneration++;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.mainScrollEl = null;
		this.drawerEl = null;
		this.quickAddInputEl = null;
		this.tasks = [];
		this.meta.clear();
		this.contentEl.empty();
	}

	private scheduleRefresh(delay = 120): void {
		if (this.isClosed || this.isReordering) return;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			void this.refresh();
		}, delay);
	}

	private async refresh(): Promise<void> {
		const generation = ++this.refreshGeneration;
		const tasks = this.loadTasks();
		if (generation !== this.refreshGeneration || this.isClosed) return;

		this.today = getTodayString();
		this.tasks = tasks;
		this.meta.clear();
		for (const task of tasks) {
			this.meta.set(task.path, readFocusMeta(this.getFrontmatter(task)));
		}

		if (this.selectedTaskId && !this.findTask(this.selectedTaskId)) {
			this.selectedTaskId = null;
		}
		this.render();
	}

	private loadTasks(): TaskInfo[] {
		const tasks: TaskInfo[] = [];
		for (const path of this.plugin.cacheManager.getAllTaskPaths()) {
			const task = this.plugin.cacheManager.getCachedTaskInfoSync(path);
			if (task) tasks.push(task);
		}
		return tasks;
	}

	private getFrontmatter(task: TaskInfo): Record<string, unknown> | undefined {
		const file = this.app.vault.getAbstractFileByPath(task.path);
		if (!(file instanceof TFile)) return undefined;
		return this.app.metadataCache.getFileCache(file)?.frontmatter;
	}

	private render(): void {
		if (this.isClosed) return;

		const previousScroll = this.mainScrollEl?.scrollTop ?? 0;
		const previousDrawerScroll = this.drawerEl?.scrollTop ?? 0;

		this.contentEl.empty();
		const shell = this.contentEl.createDiv({ cls: "fh-shell" });
		this.renderHeader(shell);

		const body = shell.createDiv({ cls: "fh-body" });
		const main = body.createDiv({ cls: "fh-main" });
		main.setAttribute("role", "main");
		this.mainScrollEl = main;
		const inner = main.createDiv({ cls: "fh-main-inner" });
		this.renderToday(inner);

		this.drawerEl = null;
		const selected = this.selectedTaskId
			? this.findTask(this.selectedTaskId)
			: null;
		if (selected) {
			shell.addClass("is-drawer-open");
			const backdrop = body.createDiv({ cls: "fh-drawer-backdrop" });
			backdrop.addEventListener("click", () => {
				this.selectedTaskId = null;
				this.render();
			});
			this.renderDrawer(body, selected);
		}

		main.scrollTop = previousScroll;
		const renderedDrawer = this.drawerEl as HTMLElement | null;
		if (renderedDrawer) renderedDrawer.scrollTop = previousDrawerScroll;
	}

	private renderHeader(shell: HTMLElement): void {
		const header = shell.createDiv({ cls: "fh-header" });
		const inner = header.createDiv({ cls: "fh-header-inner" });

		const heading = inner.createDiv({ cls: "fh-heading" });
		const titleRow = heading.createDiv({ cls: "fh-title-row" });
		titleRow.createEl("h1", {
			cls: "fh-title",
			text: uiData(this.getDisplayText(), "FocusHub is the name of the task dashboard"),
		});
		titleRow.createSpan({ cls: "fh-date", text: this.formatHeaderDate() });

		const tasks = this.todayTasks();
		const summaryParts = [`${tasks.length} 项待办`];
		const overdue = tasks.filter((task) => this.isOverdue(task)).length;
		const dueToday = tasks.filter((task) => this.isDueToday(task)).length;
		if (overdue > 0) summaryParts.push(`${overdue} 项已逾期`);
		if (dueToday > 0) summaryParts.push(`${dueToday} 项今天截止`);
		heading.createDiv({
			cls: "fh-summary",
			text: tasks.length > 0 ? summaryParts.join(" · ") : "今天没有要做的任务",
		});

		const actions = inner.createDiv({ cls: "fh-header-actions" });

		const create = actions.createEl("button", {
			cls: "fh-button fh-button--secondary",
			attr: { type: "button", title: "创建带日期和项目的任务" },
		});
		setIcon(create.createSpan({ cls: "fh-button-icon" }), "plus");
		create.createSpan({ text: "新建任务" });
		create.addEventListener("click", () => this.plugin.openTaskCreationModal());

		const more = actions.createEl("button", {
			cls: "fh-icon-button",
			attr: { type: "button", "aria-label": "更多操作", title: "更多操作" },
		});
		setIcon(more, "more-horizontal");
		more.addEventListener("click", (event) => this.openMoreMenu(event));
	}

	private renderQuickAdd(parent: HTMLElement): void {
		const form = parent.createEl("form", { cls: "fh-quickadd" });
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submitQuickAdd();
		});

		const lead = form.createSpan({ cls: "fh-quickadd-lead" });
		setIcon(lead, "plus");

		const input = form.createEl("input", {
			cls: "fh-quickadd-input",
			attr: {
				type: "text",
				placeholder: "记一件事…",
				"aria-label": "快速添加任务",
				autocomplete: "off",
			},
		});
		this.quickAddInputEl = input;
		input.value = this.quickAddDraft;
		input.addEventListener("input", () => {
			this.quickAddDraft = input.value;
		});
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				void this.submitQuickAdd();
			}
		});

		form.createSpan({ cls: "fh-quickadd-dest-label", text: "存入" });
		const destination = form.createDiv({
			cls: "fh-quickadd-dest",
			attr: { role: "group", "aria-label": "新任务去向" },
		});
		const destinations: Array<{ value: boolean; label: string; title: string }> = [
			{ value: true, label: "今天", title: "新任务计划日设为今天" },
			{
				value: false,
				label: "收件箱",
				title: uiText(msg({
					message: "Add to the inbox without a date",
					context: "views.focusHub.inboxDestination",
				})),
			},
		];
		const destinationButtons = destinations.map((option) => {
			const button = destination.createEl("button", {
				cls: `fh-quickadd-dest-option${this.quickAddToToday === option.value ? " is-active" : ""}`,
				attr: {
					type: "button",
					"aria-pressed": String(this.quickAddToToday === option.value),
					title: option.title,
				},
			});
			button.createSpan({ text: option.label });
			return button;
		});
		destinationButtons.forEach((button, index) => {
			button.addEventListener("click", () => {
				this.quickAddToToday = destinations[index].value;
				destinationButtons.forEach((candidate, candidateIndex) => {
					const active = destinations[candidateIndex].value === this.quickAddToToday;
					candidate.classList.toggle("is-active", active);
					candidate.setAttribute("aria-pressed", String(active));
				});
				input.focus();
			});
		});

		const submit = form.createEl("button", {
			cls: "fh-quickadd-submit",
			attr: {
				type: "submit",
				"aria-label": "添加任务",
				title: "添加",
			},
		});
		setIcon(submit, "arrow-up");
		submit.addEventListener("click", (event) => {
			// Some accessibility clients press the button without dispatching a
			// form submit event. Handle both paths explicitly.
			event.preventDefault();
			void this.submitQuickAdd();
		});
		if (this.quickAddBusy) {
			submit.disabled = true;
			submit.addClass("is-busy");
		}

		if (this.focusQuickAddOnRender) {
			this.focusQuickAddOnRender = false;
			const viewWindow = this.contentEl.ownerDocument.defaultView ?? window;
			viewWindow.setTimeout(() => input.focus(), 0);
		}
	}

	private renderToday(container: HTMLElement): void {
		const tasks = this.todayTasks();

		this.renderQuickAdd(container);

		const sectionHead = container.createDiv({ cls: "fh-section-head" });
		const titleWrap = sectionHead.createDiv({ cls: "fh-section-title-wrap" });
		titleWrap.createEl("h2", { cls: "fh-section-title", text: "今天" });
		titleWrap.createSpan({ cls: "fh-section-count", text: String(tasks.length) });
		sectionHead.createDiv({
			cls: "fh-today-rule",
			text: "按计划日 / 截止日收录 · 拖动排序",
		});

		if (tasks.length === 0) {
			this.renderEmptyState(container);
			return;
		}

		for (const group of this.groupTasks(tasks)) {
			this.renderGroup(container, group);
		}
	}

	private renderEmptyState(container: HTMLElement): void {
		const empty = container.createDiv({ cls: "fh-empty" });
		const icon = empty.createDiv({ cls: "fh-empty-icon" });
		setIcon(icon, "sun");
		empty.createEl("h2", { cls: "fh-empty-title", text: "今天没有要做的任务" });
		empty.createEl("p", {
			cls: "fh-empty-text",
			text: "今天由日期自动计算。给任务设置计划日或截止日，它就会出现在这里。",
		});

		const actions = empty.createDiv({ cls: "fh-empty-actions" });
		const create = actions.createEl("button", {
			cls: "fh-button fh-button--primary",
			attr: { type: "button" },
		});
		setIcon(create.createSpan({ cls: "fh-button-icon" }), "plus");
		create.createSpan({ text: "新建任务" });
		create.addEventListener("click", () => this.plugin.openTaskCreationModal());

		const browse = actions.createEl("button", {
			cls: "fh-text-button",
			text: "打开任务列表",
			attr: { type: "button" },
		});
		browse.addEventListener("click", () => {
			void this.plugin.openBasesFileForCommand("open-tasks-view");
		});
	}

	private renderGroup(container: HTMLElement, group: FocusGroup): void {
		const section = container.createDiv({ cls: "fh-group" });
		section.dataset.groupKey = group.key;

		const head = section.createDiv({ cls: "fh-group-head" });
		const title = head.createDiv({ cls: "fh-group-title" });
		title.createSpan({ cls: "fh-group-mark" });
		title.createSpan({ cls: "fh-group-label", text: group.label });
		head.createSpan({ cls: "fh-group-count", text: String(group.tasks.length) });

		const list = section.createDiv({ cls: "fh-task-list" });
		for (const task of group.tasks) {
			this.renderTaskRow(list, task, group.key);
		}
	}

	private renderTaskRow(parent: HTMLElement, task: TaskInfo, groupKey: string): void {
		const row = parent.createDiv({ cls: "fh-task-row" });
		row.dataset.groupKey = groupKey;
		row.dataset.taskId = this.taskKey(task);
		if (this.isOverdue(task)) row.addClass("is-overdue");
		if (this.isDueToday(task)) row.addClass("is-due-today");
		if (this.selectedTaskId === this.taskKey(task)) row.addClass("is-selected");

		const handle = row.createSpan({
			cls: "fh-drag-handle",
			attr: {
				"aria-label": "拖动排序",
				title: "拖动排序",
			},
		});
		handle.draggable = true;
		setIcon(handle, "grip-vertical");
		handle.addEventListener("dragstart", (event) => this.onDragStart(event, task, row));
		handle.addEventListener("dragend", () => this.clearDragState());

		const check = row.createEl("button", {
			cls: "fh-check",
			attr: {
				type: "button",
				role: "checkbox",
				"aria-checked": "false",
				"aria-label": `完成：${task.title}`,
				title: "标记完成",
			},
		});
		setIcon(check, "check");
		check.addEventListener("click", () => void this.completeTask(task));

		const main = row.createDiv({ cls: "fh-task-main" });
		const title = main.createEl("button", {
			cls: "fh-task-title",
			attr: {
				type: "button",
				title: "点击查看详情；⌘ 点击打开任务笔记",
			},
		});
		title.createSpan({ text: task.title });
		title.addEventListener("click", (event) => {
			if (event.metaKey || event.ctrlKey) {
				void this.openTaskNote(task);
			} else {
				this.openDrawer(task);
			}
		});

		const meta = main.createDiv({ cls: "fh-task-meta" });
		const due = task.due ? this.describeDue(task.due) : null;
		const dueChip = meta.createEl("button", {
			cls: `fh-chip fh-due${due ? ` ${due.className}` : " is-empty"}`,
			attr: {
				type: "button",
				title: due ? "修改截止时间" : "设置截止时间",
			},
		});
		setIcon(dueChip.createSpan({ cls: "fh-chip-icon" }), "calendar");
		dueChip.createSpan({ text: due ? due.label : "设置截止" });
		dueChip.addEventListener("click", () => this.openDatePicker(task, "due"));

		const scheduledChip = meta.createEl("button", {
			cls: `fh-chip fh-scheduled${task.scheduled ? "" : " is-empty"}`,
			attr: {
				type: "button",
				title: task.scheduled ? "修改计划开始日期" : "设置计划开始日期",
			},
		});
		setIcon(scheduledChip.createSpan({ cls: "fh-chip-icon" }), "calendar-clock");
		scheduledChip.createSpan({
			text: task.scheduled
				? `计划 ${this.describeScheduled(task.scheduled)}`
				: "设置计划",
		});
		scheduledChip.addEventListener("click", () =>
			this.openDatePicker(task, "scheduled")
		);

		const priority = this.plugin.priorityManager.getPriorityConfig(task.priority);
		if (priority && priority.value !== "none" && priority.weight >= 3) {
			const chip = meta.createEl("button", {
				cls: "fh-chip fh-priority",
				attr: { type: "button", title: "点击切换优先级" },
			});
			chip.style.setProperty("--fh-priority-color", priority.color);
			chip.createSpan({ text: priorityLabel(task.priority) });
			chip.addEventListener("click", () => void this.cyclePriority(task));
		}

		const status = this.plugin.statusManager.getStatusConfig(task.status);
		if (status && status.value !== this.plugin.settings.defaultTaskStatus) {
			const chip = meta.createEl("button", {
				cls: "fh-chip fh-status",
				attr: { type: "button", title: "查看任务详情" },
			});
			chip.style.setProperty("--fh-status-color", status.color);
			chip.createSpan({ cls: "fh-status-dot" });
			chip.createSpan({ text: statusLabel(task.status) });
			chip.addEventListener("click", () => this.openDrawer(task));
		}

		const project = (task.projects ?? []).find(
			(entry) => entry.trim().length > 0
		);
		if (project) {
			const chip = meta.createEl("button", {
				cls: "fh-chip fh-row-project",
				attr: { type: "button", title: "查看任务详情" },
			});
			setIcon(chip.createSpan({ cls: "fh-chip-icon" }), "folder");
			chip.createSpan({
				text: this.projectLabel(project, task.path),
			});
			chip.addEventListener("click", () => this.openDrawer(task));
		}

		const deleteLabel = uiText(deleteTaskMessage);
		const remove = row.createEl("button", {
			cls: "fh-icon-button fh-row-delete",
			attr: {
				type: "button",
				"aria-label": `${deleteLabel}: ${task.title}`,
				title: deleteLabel,
			},
		});
		setIcon(remove, "trash-2");
		remove.addEventListener("click", () => void this.deleteTask(task));

		row.addEventListener("click", (event) => {
			const target = event.target as HTMLElement | null;
			if (!target) return;
			if (target.closest(".fh-drag-handle")) return;
			if (target.closest("button, input, select, textarea, a")) return;
			this.openDrawer(task);
		});

		row.addEventListener("dragover", (event) => this.onRowDragOver(event, row));
		row.addEventListener("dragleave", () => {
			row.removeClass("is-drop-before");
			row.removeClass("is-drop-after");
			row.removeClass("is-drop-invalid");
		});
		row.addEventListener("drop", (event) => {
			void this.onRowDrop(event, task, groupKey, row);
		});
	}

	private renderDrawer(body: HTMLElement, task: TaskInfo): void {
		const drawer = body.createDiv({ cls: "fh-drawer" });
		drawer.setAttribute("role", "complementary");
		drawer.setAttribute("aria-label", "任务详情");
		this.drawerEl = drawer;

		const head = drawer.createDiv({ cls: "fh-drawer-head" });
		const eyebrow = head.createDiv({ cls: "fh-drawer-eyebrow", text: "任务详情" });
		eyebrow.setAttribute("aria-hidden", "true");
		const close = head.createEl("button", {
			cls: "fh-icon-button",
			attr: { type: "button", "aria-label": "关闭详情", title: "关闭" },
		});
		setIcon(close, "x");
		close.addEventListener("click", () => {
			this.selectedTaskId = null;
			this.render();
		});

		const titleInput = drawer.createEl("textarea", {
			cls: "fh-drawer-title",
			attr: {
				rows: "1",
				"aria-label": "任务标题",
				spellcheck: "false",
			},
		});
		titleInput.value = task.title;
		const commitTitle = () => {
			void this.saveTitle(task, titleInput.value);
		};
		titleInput.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				titleInput.blur();
			} else if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				titleInput.value = task.title;
				titleInput.blur();
			}
		});
		titleInput.addEventListener("blur", () => {
			if (titleInput.value.trim() !== task.title) commitTitle();
		});

		const grid = drawer.createDiv({ cls: "fh-drawer-grid" });
		this.renderStatusField(grid, task);
		this.renderPriorityField(grid, task);

		const dates = drawer.createDiv({ cls: "fh-drawer-section" });
		dates.createDiv({ cls: "fh-drawer-label", text: "日期" });
		this.renderDateRow(dates, task, "due", "截止");
		this.renderDateRow(dates, task, "scheduled", "计划");
		dates.createDiv({
			cls: "fh-drawer-date-hint",
			text: "计划日或截止日决定任务是否出现在这里。",
		});

		this.renderProjectsSection(drawer, task);

		const actions = drawer.createDiv({ cls: "fh-drawer-actions" });
		const open = actions.createEl("button", {
			cls: "fh-button fh-button--secondary",
			attr: { type: "button" },
		});
		setIcon(open.createSpan({ cls: "fh-button-icon" }), "external-link");
		open.createSpan({ text: "打开任务笔记" });
		open.addEventListener("click", () => void this.openTaskNote(task));

		const edit = actions.createEl("button", {
			cls: "fh-button fh-button--secondary",
			attr: { type: "button" },
		});
		setIcon(edit.createSpan({ cls: "fh-button-icon" }), "pencil");
		edit.createSpan({ text: "编辑全部字段" });
		edit.addEventListener("click", () => this.openEditModal(task));

		const remove = actions.createEl("button", {
			cls: "fh-button fh-button--danger",
			attr: { type: "button" },
		});
		setIcon(remove.createSpan({ cls: "fh-button-icon" }), "trash-2");
		remove.createSpan({ text: uiText(deleteTaskMessage) });
		remove.addEventListener("click", () => void this.deleteTask(task));

		const foot = drawer.createDiv({ cls: "fh-drawer-foot" });
		foot.createDiv({ cls: "fh-drawer-path", text: task.path });
	}

	private renderStatusField(parent: HTMLElement, task: TaskInfo): void {
		const field = parent.createDiv({ cls: "fh-field" });
		field.createEl("label", { cls: "fh-field-label", text: "状态" });
		const select = field.createEl("select", {
			cls: "fh-select",
			attr: { "aria-label": "任务状态" },
		});
		const statuses = this.plugin.statusManager
			.getAllStatuses()
			.sort((a, b) => a.order - b.order);
		for (const status of statuses) {
			const option = select.createEl("option", {
				text: statusLabel(status.value),
				attr: { value: status.value },
			});
			if (status.value === task.status) option.selected = true;
		}
		select.addEventListener("change", () => {
			void this.updateStatus(task, select.value);
		});
	}

	private renderPriorityField(parent: HTMLElement, task: TaskInfo): void {
		const field = parent.createDiv({ cls: "fh-field" });
		field.createEl("label", { cls: "fh-field-label", text: "优先级" });
		const select = field.createEl("select", {
			cls: "fh-select",
			attr: { "aria-label": "任务优先级" },
		});
		const priorities = this.plugin.priorityManager
			.getAllPriorities()
			.sort((a, b) => b.weight - a.weight);
		for (const priority of priorities) {
			const option = select.createEl("option", {
				text: priorityLabel(priority.value),
				attr: { value: priority.value },
			});
			if (priority.value === task.priority) option.selected = true;
		}
		select.addEventListener("change", () => {
			void this.updatePriority(task, select.value);
		});
	}

	private renderDateRow(
		parent: HTMLElement,
		task: TaskInfo,
		field: "due" | "scheduled",
		label: string
	): void {
		const value = field === "due" ? task.due : task.scheduled;
		const row = parent.createDiv({ cls: "fh-date-row" });

		const edit = row.createEl("button", {
			cls: `fh-date-value${value ? "" : " is-empty"}`,
			attr: {
				type: "button",
				title: value ? `修改${label}日期` : `设置${label}日期`,
				"aria-label": value ? `修改${label}日期` : `设置${label}日期`,
			},
		});
		edit.createSpan({ cls: "fh-date-label", text: label });
		setIcon(
			edit.createSpan({ cls: "fh-chip-icon" }),
			field === "due" ? "calendar" : "calendar-clock"
		);
		edit.createSpan({
			cls: "fh-date-text",
			text: value ? this.formatDateValue(value) : "点击选择",
		});
		edit.addEventListener("click", () => this.openDatePicker(task, field));

		if (value) {
			const clear = row.createEl("button", {
				cls: "fh-icon-button fh-date-clear",
				attr: { type: "button", "aria-label": `清除${label}日期`, title: "清除" },
			});
			setIcon(clear, "x");
			clear.addEventListener("click", () => {
				void this.clearDate(task, field);
			});
		}
	}

	private renderProjectsSection(drawer: HTMLElement, task: TaskInfo): void {
		const projects = (task.projects ?? []).filter((project) => project.trim().length > 0);
		const section = drawer.createDiv({ cls: "fh-drawer-section" });
		section.createDiv({ cls: "fh-drawer-label", text: "归属" });
		const chips = section.createDiv({ cls: "fh-project-chips" });

		for (const project of projects) {
			const chip = chips.createSpan({ cls: "fh-project-chip" });
			setIcon(chip.createSpan({ cls: "fh-chip-icon" }), "folder");
			chip.createSpan({
				cls: "fh-project-chip-label",
				text: this.projectLabel(project, task.path),
			});
			const remove = chip.createEl("button", {
				cls: "fh-project-chip-remove",
				attr: {
					type: "button",
					"aria-label": `移除归属：${project}`,
					title: "移除",
				},
			});
			setIcon(remove, "x");
			remove.addEventListener("click", () => {
				void this.removeProject(task, project);
			});
		}

		if (projects.length === 0) {
			chips.createSpan({ cls: "fh-project-empty", text: "独立任务" });
		}

		const add = section.createEl("button", {
			cls: "fh-text-button fh-project-add",
			attr: { type: "button" },
		});
		setIcon(add.createSpan({ cls: "fh-button-icon" }), "plus");
		add.createSpan({ text: "添加项目或父任务" });
		add.addEventListener("click", () => this.openProjectPicker(task));
	}

	private projectLabel(project: string, taskPath: string): string {
		return uiData(
			getProjectDisplayName(project, this.app, taskPath) || project,
			"Project title, alias or link from the task and project notes"
		);
	}

	private openDrawer(task: TaskInfo): void {
		this.selectedTaskId = this.taskKey(task);
		this.render();
	}

	private async openTaskNote(task: TaskInfo): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(task.path);
		if (!(file instanceof TFile)) {
			showToast({ intent: "error", message: "找不到任务文件" });
			return;
		}
		await this.app.workspace.getLeaf("tab").openFile(file);
	}

	private openEditModal(task: TaskInfo): void {
		new TaskEditModal(this.app, this.plugin, {
			task,
			onTaskUpdated: (updated) => {
				this.replaceTask(task, updated);
				this.render();
			},
		}).open();
	}

	private openDatePicker(task: TaskInfo, field: "due" | "scheduled"): void {
		const value = field === "due" ? task.due : task.scheduled;
		new DateTimePickerModal(this.app, {
			currentDate: value ? getDatePart(value) : null,
			currentTime: value ? getTimePart(value) : null,
			dateRole: field,
			plugin: this.plugin,
			hideNaturalLanguageInput: true,
			hideDateInput: true,
			quickActionsSelectImmediately: false,
			timeSelection: "select",
			onSelect: (date, time) => {
				if (this.isClosed) return;
				void this.applyDate(task, field, date, time);
			},
		}).open();
	}

	private async applyDate(
		task: TaskInfo,
		field: "due" | "scheduled",
		date: string | null,
		time: string | null
	): Promise<void> {
		try {
			const value = date ? (time ? combineDateAndTime(date, time) : date) : undefined;
			const updated = await this.plugin.taskService.updateProperty(task, field, value);
			this.replaceTask(task, updated);
			this.render();
		} catch (error) {
			this.reportError("修改日期失败", error);
		}
	}

	private async clearDate(task: TaskInfo, field: "due" | "scheduled"): Promise<void> {
		try {
			const updated = await this.plugin.taskService.updateProperty(task, field, undefined);
			this.replaceTask(task, updated);
			this.render();
		} catch (error) {
			this.reportError("清除日期失败", error);
		}
	}

	private openProjectPicker(task: TaskInfo): void {
		new ProjectSelectModal(this.app, this.plugin, (file) => {
			if (!(file instanceof TFile)) return;
			if (file.path === task.path) {
				showToast({ intent: "error", message: "不能把任务归到自己" });
				return;
			}
			void this.addProject(task, file);
		}).open();
	}

	private async addProject(task: TaskInfo, file: TFile): Promise<void> {
		try {
			const freshTask =
				(await this.plugin.cacheManager.getTaskInfo(task.path)) ?? task;
			const updated = await addTaskToProject(this.plugin, freshTask, file);
			if (!updated) return;
			this.replaceTask(freshTask, updated);
			this.render();
		} catch (error) {
			this.reportError("添加项目失败", error);
		}
	}

	private async removeProject(task: TaskInfo, project: string): Promise<void> {
		try {
			const freshTask =
				(await this.plugin.cacheManager.getTaskInfo(task.path)) ?? task;
			const nextProjects = (freshTask.projects ?? []).filter(
				(entry) => entry !== project
			);
			const updated = await this.plugin.taskService.updateTask(freshTask, {
				projects: nextProjects,
			});
			this.replaceTask(freshTask, updated);
			this.render();
		} catch (error) {
			this.reportError("移除项目失败", error);
		}
	}

	private async saveTitle(task: TaskInfo, rawTitle: string): Promise<void> {
		const title = rawTitle.trim();
		if (!title || title === task.title) {
			if (!title) showToast({ intent: "error", message: "任务标题不能为空" });
			this.render();
			return;
		}
		try {
			const updated = await this.plugin.taskService.updateTask(task, { title });
			this.replaceTask(task, updated);
			this.render();
		} catch (error) {
			this.reportError("修改标题失败", error);
		}
	}

	private async updateStatus(task: TaskInfo, status: string): Promise<void> {
		if (status === task.status) return;
		try {
			const updated = await this.plugin.taskService.updateProperty(task, "status", status);
			this.replaceTask(task, updated);
			if (this.plugin.statusManager.isCompletedStatus(updated.status)) {
				this.selectedTaskId = null;
				this.render();
				showToast({ message: "已完成" });
				return;
			}
			this.render();
		} catch (error) {
			this.reportError("更新状态失败", error);
		}
	}

	private async updatePriority(task: TaskInfo, priority: string): Promise<void> {
		if (priority === task.priority) return;
		try {
			const updated = await this.plugin.taskService.updateProperty(
				task,
				"priority",
				priority
			);
			this.replaceTask(task, updated);
			this.render();
		} catch (error) {
			this.reportError("更新优先级失败", error);
		}
	}

	private async cyclePriority(task: TaskInfo): Promise<void> {
		const next = this.plugin.priorityManager.getNextPriority(task.priority);
		await this.updatePriority(task, next);
	}

	private async completeTask(task: TaskInfo): Promise<void> {
		try {
			const updated = await this.plugin.taskService.toggleStatus(task);
			this.replaceTask(task, updated);
			if (this.isTaskDone(updated)) {
				if (this.selectedTaskId === this.taskKey(updated)) {
					this.selectedTaskId = null;
				}
				this.render();
				showToast({ message: updated.recurrence ? "已完成本次" : "已完成" });
				return;
			}
			this.render();
		} catch (error) {
			this.reportError("完成任务失败", error);
		}
	}

	private async deleteTask(task: TaskInfo): Promise<void> {
		const path = task.path;
		if (this.deletingTaskPaths.has(path)) return;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			this.showMissingTask();
			return;
		}

		this.deletingTaskPaths.add(path);
		try {
			const confirmed = await showConfirmationModal(this.app, {
				title: uiText(deleteTaskMessage),
				message: uiText(
					msg({ message: "Delete the task “{title}”?", context: "views.focusHub.confirmDelete" }),
					{ title: uiData(task.title, "Title read from the selected TaskNotes file") }
				),
				confirmText: uiText(msg({ message: "Delete", context: "contextMenus.task.delete" })),
				isDestructive: true,
			});
			if (!confirmed || this.isClosed) return;
			if (this.app.vault.getAbstractFileByPath(path) !== file) {
				this.showMissingTask();
				return;
			}
			const currentTask = this.plugin.cacheManager.getCachedTaskInfoSync(path) ?? task;
			if (await deleteNotesWithUndo(this.plugin, [{ file, task: currentTask }])) {
				await this.refresh();
			}
		} finally {
			this.deletingTaskPaths.delete(path);
		}
	}

	private showMissingTask(): void {
		showToast({
			intent: "error",
			message: uiText(msg({ message: "Task not found", context: "modals.actionPalette.taskNotFound" })),
		});
	}

	private openMoreMenu(event: MouseEvent): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle("新建任务")
				.setIcon("plus")
				.onClick(() => this.plugin.openTaskCreationModal())
		);
		menu.addItem((item) =>
			item
				.setTitle("打开任务列表")
				.setIcon("list-todo")
				.onClick(() => void this.plugin.openBasesFileForCommand("open-tasks-view"))
		);
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle("刷新")
				.setIcon("refresh-cw")
				.onClick(() => void this.refresh())
		);
		menu.showAtMouseEvent(event);
	}

	private async submitQuickAdd(): Promise<void> {
		if (this.quickAddBusy) return;
		// Read the live field value: autofill and accessibility clients can set
		// the input without dispatching an `input` event.
		const title = (this.quickAddInputEl?.value ?? this.quickAddDraft).trim();
		if (!title) return;

		this.quickAddBusy = true;
		const addToToday = this.quickAddToToday;
		try {
			const { taskInfo } = await this.plugin.taskService.createTask(
				{
					title,
					scheduled: addToToday ? this.today : undefined,
				},
				{ applyDefaults: false, applyTemplate: false }
			);
			this.tasks.push(taskInfo);
			this.quickAddDraft = "";
			this.focusQuickAddOnRender = true;
			this.quickAddBusy = false;
			this.render();
			if (addToToday) {
				showToast({ message: "已安排在今天" });
			} else {
				showToast({
					message: uiText(msg({
						message: "Added to the inbox",
						context: "views.focusHub.addedToInbox",
					})),
					action: {
						label: "安排到今天",
						run: async () => {
							const updated = await this.plugin.taskService.updateProperty(
								taskInfo,
								"scheduled",
								this.today
							);
							this.replaceTask(taskInfo, updated);
							this.render();
						},
					},
				});
			}
		} catch (error) {
			this.reportError("添加任务失败", error);
		} finally {
			this.quickAddBusy = false;
		}
	}

	private todayTasks(): TaskInfo[] {
		return this.tasks
			.filter(
				(task) =>
					!task.archived &&
					!this.isTaskDone(task) &&
					this.todayGroupInfo(task) !== null
			)
			.sort((a, b) => {
				const rankA = this.todayGroupInfo(a)?.rank ?? 99;
				const rankB = this.todayGroupInfo(b)?.rank ?? 99;
				if (rankA !== rankB) return rankA - rankB;
				return this.compareTasksInGroup(a, b);
			});
	}

	private todayGroupInfo(task: TaskInfo): TodayGroupInfo | null {
		const today = this.today;
		const dueDay = task.due ? getDatePart(task.due) : "";
		const startDay = task.scheduled ? getDatePart(task.scheduled) : "";

		if (dueDay && dueDay < today) {
			return { key: "overdue", label: "已逾期", rank: 0 };
		}
		if (dueDay === today) {
			return { key: "due-today", label: "今天截止", rank: 1 };
		}
		if (startDay === today) {
			return { key: "in-progress", label: "今天安排或进行中", rank: 2 };
		}
		if (startDay && startDay < today && dueDay && dueDay > today) {
			return { key: "in-progress", label: "今天安排或进行中", rank: 2 };
		}
		if (startDay && startDay < today) {
			return { key: "started-past", label: "计划已过", rank: 3 };
		}
		return null;
	}

	private groupTasks(tasks: TaskInfo[]): FocusGroup[] {
		const groups = new Map<string, FocusGroup>();
		const ranks = new Map<string, number>();
		for (const task of tasks) {
			const info = this.todayGroupInfo(task);
			if (!info) continue;
			let group = groups.get(info.key);
			if (!group) {
				group = { key: info.key, label: info.label, tasks: [] };
				groups.set(info.key, group);
				ranks.set(info.key, info.rank);
			}
			group.tasks.push(task);
		}

		return [...groups.values()].sort(
			(a, b) => (ranks.get(a.key) ?? 99) - (ranks.get(b.key) ?? 99)
		);
	}

	private groupKey(task: TaskInfo): string {
		return this.todayGroupInfo(task)?.key ?? "";
	}

	private compareTasksInGroup(a: TaskInfo, b: TaskInfo): number {
		const orderA = this.meta.get(a.path)?.order ?? Number.MAX_SAFE_INTEGER;
		const orderB = this.meta.get(b.path)?.order ?? Number.MAX_SAFE_INTEGER;
		if (orderA !== orderB) return orderA - orderB;

		const dueCompare = this.compareDue(a.due, b.due);
		if (dueCompare !== 0) return dueCompare;

		const priorityCompare =
			this.plugin.priorityManager.getPriorityWeight(b.priority) -
			this.plugin.priorityManager.getPriorityWeight(a.priority);
		if (priorityCompare !== 0) return priorityCompare;

		return a.title.localeCompare(b.title, "zh-CN");
	}

	private compareDue(a: string | undefined, b: string | undefined): number {
		const dateA = a ? getDatePart(a) : "";
		const dateB = b ? getDatePart(b) : "";
		if (!dateA && !dateB) return 0;
		if (!dateA) return 1;
		if (!dateB) return -1;
		return dateA.localeCompare(dateB);
	}

	private isTaskDone(task: TaskInfo): boolean {
		if (this.plugin.statusManager.isCompletedStatus(task.status)) return true;
		if (!task.recurrence) return false;
		try {
			return isTaskInstanceCompleted(
				task,
				parseDateToLocal(this.today),
				this.plugin.statusManager,
				this.plugin.settings.defaultTaskStatus
			);
		} catch {
			return false;
		}
	}

	private isOverdue(task: TaskInfo): boolean {
		return Boolean(task.due && getDatePart(task.due) < this.today);
	}

	private isDueToday(task: TaskInfo): boolean {
		return Boolean(task.due && getDatePart(task.due) === this.today);
	}

	private describeScheduled(scheduled: string): string {
		const date = getDatePart(scheduled);
		const diff = this.dayDiff(date);
		if (diff === 0) return "今天";
		if (diff === 1) return "明天";
		try {
			return monthDayLabel(parseDateToLocal(date));
		} catch {
			return "未设置";
		}
	}

	private describeDue(due: string): DueDescription {
		const date = getDatePart(due);
		const time = getTimePart(due);
		const dueSuffix = time ? ` ${time.slice(0, 5)} 截止` : "截止";
		const diff = this.dayDiff(date);

		if (diff < 0) {
			return { label: `逾期 ${Math.abs(diff)} 天`, className: "is-overdue" };
		}
		if (diff === 0) {
			return { label: `今天${dueSuffix}`, className: "is-today" };
		}
		if (diff === 1) {
			return { label: `明天${dueSuffix}`, className: "is-soon" };
		}
		if (diff <= 7) {
			const parsed = parseDateToLocal(date);
			return {
				label: `${weekdayLabel(parsed)}${dueSuffix}`,
				className: "is-soon",
			};
		}

		const parsed = parseDateToLocal(date);
		return {
			label: `${monthDayLabel(parsed)}${dueSuffix}`,
			className: "is-future",
		};
	}

	private dayDiff(date: string): number {
		try {
			const target = parseDateToLocal(date);
			const today = parseDateToLocal(this.today);
			return Math.round((target.getTime() - today.getTime()) / 86400000);
		} catch {
			return 0;
		}
	}

	private formatHeaderDate(): string {
		const now = new Date();
		return `${now.getMonth() + 1}月${now.getDate()}日 · ${weekdayLabel(now)}`;
	}

	private formatHumanDate(date: string): string {
		try {
			const parsed = parseDateToLocal(date);
			return `${monthDayLabel(parsed)} · ${weekdayLabel(parsed)}`;
		} catch {
			return uiData(date, "Original task note date shown when it cannot be formatted");
		}
	}

	private formatDateValue(value: string): string {
		const date = getDatePart(value);
		const time = getTimePart(value);
		const dateLabel = this.formatHumanDate(date);
		return time ? `${dateLabel} ${time.slice(0, 5)}` : dateLabel;
	}

	private taskKey(task: TaskInfo): string {
		return task.id?.trim() || task.path;
	}

	private findTask(key: string): TaskInfo | null {
		return this.tasks.find((task) => this.taskKey(task) === key) ?? null;
	}

	private replaceTask(original: TaskInfo, updated: TaskInfo): void {
		const oldKey = this.taskKey(original);
		const oldMeta = this.meta.get(original.path);
		const existed = this.tasks.some((task) => task.path === original.path);
		this.tasks = existed
			? this.tasks.map((task) => (task.path === original.path ? updated : task))
			: [...this.tasks.filter((task) => task.path !== updated.path), updated];

		if (oldMeta && original.path !== updated.path) {
			this.meta.delete(original.path);
			this.meta.set(updated.path, oldMeta);
		}
		if (this.selectedTaskId === oldKey) {
			this.selectedTaskId = this.taskKey(updated);
		}
	}

	private onDragStart(event: DragEvent, task: TaskInfo, row: HTMLElement): void {
		const key = this.taskKey(task);
		this.draggedTaskId = key;
		this.draggedGroupKey = this.groupKey(task);
		row.addClass("is-dragging");
		if (event.dataTransfer) {
			event.dataTransfer.effectAllowed = "move";
			event.dataTransfer.setData("text/plain", key);
		}
	}

	private onRowDragOver(event: DragEvent, row: HTMLElement): void {
		if (!this.draggedTaskId) return;
		event.preventDefault();
		event.stopPropagation();
		this.clearDropIndicators();

		const rowGroupKey = row.dataset.groupKey ?? "";
		const sameGroup = rowGroupKey === this.draggedGroupKey;
		if (event.dataTransfer) {
			event.dataTransfer.dropEffect = sameGroup ? "move" : "none";
		}
		if (!sameGroup) {
			row.addClass("is-drop-invalid");
			return;
		}

		const rect = row.getBoundingClientRect();
		const before = event.clientY < rect.top + rect.height / 2;
		row.classList.toggle("is-drop-before", before);
		row.classList.toggle("is-drop-after", !before);
	}

	private async onRowDrop(
		event: DragEvent,
		target: TaskInfo,
		groupKey: string,
		row: HTMLElement
	): Promise<void> {
		event.preventDefault();
		event.stopPropagation();
		const sourceKey = this.draggedTaskId;
		const sourceGroupKey = this.draggedGroupKey;
		const insertBefore = row.classList.contains("is-drop-before");
		this.clearDragState();

		if (!sourceKey) return;
		if (sourceGroupKey !== groupKey) {
			showToast({ message: "只能在同一项目组内排序" });
			return;
		}
		const source = this.tasks.find((task) => this.taskKey(task) === sourceKey);
		if (!source || this.taskKey(source) === this.taskKey(target)) return;
		await this.reorderWithinGroup(source, target, insertBefore);
	}

	private async reorderWithinGroup(
		source: TaskInfo,
		target: TaskInfo | null,
		insertBefore: boolean
	): Promise<void> {
		const groupKey = this.groupKey(source);
		const groupTasks = this.todayTasks().filter(
			(task) => this.groupKey(task) === groupKey
		);
		const sourceIndex = groupTasks.findIndex(
			(task) => this.taskKey(task) === this.taskKey(source)
		);
		if (sourceIndex < 0) return;

		const withoutSource = groupTasks.filter((_, index) => index !== sourceIndex);
		let insertIndex = withoutSource.length;
		if (target) {
			const targetIndex = withoutSource.findIndex(
				(task) => this.taskKey(task) === this.taskKey(target)
			);
			if (targetIndex < 0) return;
			insertIndex = insertBefore ? targetIndex : targetIndex + 1;
		}

		const ordered = [
			...withoutSource.slice(0, insertIndex),
			source,
			...withoutSource.slice(insertIndex),
		];
		const changed = ordered.some(
			(task, index) => this.meta.get(task.path)?.order !== index
		);
		if (!changed) {
			this.render();
			return;
		}

		this.isReordering = true;
		try {
			await Promise.all(
				ordered.map(async (task, index) => {
					if (this.meta.get(task.path)?.order === index) return;
					const updated = await this.plugin.taskService.updateTask(task, {
						customFrontmatter: { [FOCUSHUB_ORDER_FIELD]: index },
					});
					this.replaceTask(task, updated);
					this.meta.set(updated.path, { order: index });
				})
			);
		} catch (error) {
			this.reportError("调整顺序失败", error);
		} finally {
			this.isReordering = false;
		}
		this.render();
	}

	private clearDropIndicators(): void {
		this.contentEl
			.querySelectorAll<HTMLElement>(".fh-task-row")
			.forEach((row) => {
				row.removeClass("is-drop-before");
				row.removeClass("is-drop-after");
				row.removeClass("is-drop-invalid");
			});
	}

	private clearDragState(): void {
		this.draggedTaskId = null;
		this.draggedGroupKey = null;
		this.contentEl
			.querySelectorAll<HTMLElement>(".fh-task-row")
			.forEach((row) => {
				row.removeClass("is-dragging");
				row.removeClass("is-drop-before");
				row.removeClass("is-drop-after");
				row.removeClass("is-drop-invalid");
			});
	}

	private reportError(message: string, error: unknown): void {
		focushubLogger.error("FocusHub action failed", {
			category: "persistence",
			operation: "focushub-action",
			error: error instanceof Error ? error.message : String(error),
		});
		showToast({ intent: "error", message });
	}
}
