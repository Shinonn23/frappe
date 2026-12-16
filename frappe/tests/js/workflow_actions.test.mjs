import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = (name) =>
	fs.readFileSync(new URL(`../../public/js/frappe/${name}.js`, import.meta.url), "utf8");

function fixture() {
	const roles = ["Reviewer", "Manager"];
	const frappe = {
		provide() {},
		ui: { form: {} },
		session: { user: "reviewer" },
		user_roles: roles,
	};
	const context = { frappe, __: (label) => (label === "Approve" ? "อนุมัติ" : label) };
	vm.runInNewContext(source("model/workflow"), context);
	vm.runInNewContext(source("form/workflow"), context);
	const items = [];
	const form = Object.create(frappe.ui.form.States.prototype);
	form.state_fieldname = "state";
	form.frm = {
		page: {
			add_action_item: (label, callback) => items.push({ label, callback }),
			clear_actions_menu: () => items.splice(0),
		},
		doc: { doctype: "Order", name: "Order A", state: "Waiting", owner: "maker" },
	};
	form.setup_btn = (actions) => (form.active = actions.length > 0);
	form.handle_workflow_action = (row) => (form.applied = row);
	const transitions = [
		{ action: "Approve", allowed: "Reviewer", next_state: "First" },
		{ action: "Approve", allowed: "Manager", next_state: "Second" },
		{ action: "Approve and Submit", allowed: "Manager" },
		{ action: "Return for Changes", allowed: "Manager" },
	];
	frappe.workflow.workflows.Order = { transitions };
	frappe.workflow.get_transitions = async () => transitions;
	return { form, frappe, items, transitions, context };
}

test("a native action shared by roles appears once and applies the stored name and server-selected branch", async () => {
	const { form, items, transitions, frappe } = fixture();
	form.refresh();
	await form.action_request;
	assert.deepEqual(
		items.map((item) => item.label),
		["อนุมัติ", "Approve and Submit", "Return for Changes"]
	);
	items[0].callback();
	assert.equal(form.applied, transitions[1]);
	assert.deepEqual(
		[...frappe.workflow.get_all_transition_actions("Order")],
		["Approve", "Approve and Submit", "Return for Changes"]
	);
	assert.equal(transitions.length, 4);
});

test("the last matching role controls self approval, just as on the server", async () => {
	const { form, items, transitions } = fixture();
	form.frm.doc.owner = "reviewer";
	transitions[0].allow_self_approval = 1;
	form.refresh();
	await form.action_request;
	assert.equal(items.length, 0);
	assert.equal(form.active, false);
	transitions[1].allow_self_approval = 1;
	form.refresh();
	await form.action_request;
	assert.equal(items.length, 1);
});

test("stale transition responses, dirty forms, and new documents never add another action", async () => {
	const { form, frappe, items, transitions } = fixture();
	let resolve;
	frappe.workflow.get_transitions = () => new Promise((done) => (resolve = done));
	form.refresh();
	const old = form.action_request;
	const previous = resolve;
	form.refresh();
	resolve([transitions[3]]);
	await form.action_request;
	previous(transitions);
	await old;
	assert.equal(items.length, 1);
	form.frm.doc.__unsaved = 1;
	form.refresh();
	assert.equal(items.length, 0);
	assert.equal(form.action_request, null);
	form.frm.doc.__islocal = 1;
	form.set_default_state = () => {};
	form.refresh();
	assert.equal(items.length, 0);
});

test("a list response for a previous selection cannot re-enable a button", async () => {
	const { frappe, context } = fixture();
	const src = source("list/list_view");
	const method = src.slice(
		src.indexOf("\n\ttoggle_workflow_actions() {"),
		src.indexOf("\n\tget_actions_menu_items() {")
	);
	const requests = [];
	frappe.model = { has_workflow: () => true };
	frappe.xcall = () => new Promise((resolve) => requests.push(resolve));
	let selection = [{ name: "A" }];
	const item = {
		addClass() {},
		removeClass() {},
		closest() {
			return this;
		},
		toggle(visible) {
			this.visible = visible;
		},
	};
	const list = {
		doctype: "Order",
		get_checked_items: () => selection,
		workflow_action_items: { Approve: item },
		...vm.runInNewContext(`({${method}})`, context),
	};
	const old = list.toggle_workflow_actions();
	selection = [{ name: "B" }];
	const latest = list.toggle_workflow_actions();
	requests[1]([]);
	await latest;
	requests[0](["Approve"]);
	await old;
	assert.equal(item.visible, false);
});

test("a current assignment stays visible in comments without including other custom history", () => {
	const src = source("form/footer/form_timeline");
	const method = src.slice(
		src.indexOf("\n\tget_custom_timeline_contents() {"),
		src.indexOf("\n\tsetup_reply(")
	);
	const timeline = {
		...vm.runInNewContext(`({${method}})`),
		only_communication: true,
		doc_info: {
			additional_timeline_content: [
				{ content: "Custom event" },
				{ content: "Review by Jane", show_in_communication: true },
			],
		},
	};
	const result = timeline.get_custom_timeline_contents();
	assert.equal(result.length, 1);
	assert.equal(result[0].content, "Review by Jane");
	timeline.only_communication = false;
	assert.equal(timeline.get_custom_timeline_contents().length, 2);
});

test("workflow help lists one action with each matching role once", async () => {
	const { form, frappe, items, transitions, context } = fixture();
	delete form.setup_btn;
	form.frm.doctype = "Order";
	form.frm.toolbar = {};
	form.frm.page.btn_primary = form.frm.page.btn_secondary = { addClass() {} };
	transitions.push({ ...transitions[1] });
	frappe.workflow.get_document_state_roles = () => ["Editor", "Editor"];
	frappe.workflow.workflows.Order.name = "Order workflow";
	frappe.utils = { escape_html: String, bold: (s) => "<b>" + s + "</b>" };
	let html;
	context.$ = () => ({
		html(value) {
			html = value;
			return this;
		},
		css() {},
	});
	frappe.ui.Dialog = class {
		show() {}
	};
	form.refresh();
	await form.action_request;
	items.find((item) => item.label === "Help").callback();
	assert.equal(html.split("อนุมัติ").length - 1, 1);
	assert.match(html, /อนุมัติ<\/b> by Role Reviewer, Manager<br>/);
	assert.equal(html.split("Editor").length - 1, 1);
});
