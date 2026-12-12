// Copyright (c) 2015, Frappe Technologies Pvt. Ltd. and Contributors
// MIT License. See license.txt

frappe.ui.form.States = class FormStates {
	constructor(opts) {
		$.extend(this, opts);
		this.state_fieldname = frappe.workflow.get_state_fieldname(this.frm.doctype);

		// no workflow?
		if (!this.state_fieldname) return;

		this.update_fields = frappe.workflow.get_update_fields(this.frm.doctype);

		var me = this;
		$(this.frm.wrapper).bind("render_complete", function () {
			me.refresh();
		});
	}

	setup_help() {
		var me = this;
		this.frm.page.add_action_item(
			__("Help"),
			function () {
				frappe.workflow.setup(me.frm.doctype);
				var state = me.get_state();
				var d = new frappe.ui.Dialog({
					title: "Workflow: " + frappe.workflow.workflows[me.frm.doctype].name,
				});

				frappe.workflow.get_transitions(me.frm.doc).then((transitions) => {
					const next_actions =
						$.map(
							transitions,
							(d) => `${frappe.utils.bold(d.action)} ${__("by Role")} ${d.allowed}`
						).join(", ") || __("None: End of Workflow").bold();

					const document_editable_by = frappe.workflow
						.get_document_state_roles(me.frm.doctype, state)
						.map((role) => frappe.utils.bold(role))
						.join(", ");

					$(d.body)
						.html(
							`
					<p>${__("Current status")}: ${frappe.utils.bold(state)}</p>
					<p>${__("Document is only editable by users with role")}: ${document_editable_by}</p>
					<p>${__("Next actions")}: ${next_actions}</p>
					<p>${__("{0}: Other permission rules may also apply", [__("Note").bold()])}</p>
				`
						)
						.css({ padding: "15px" });

					d.show();
				});
			},
			true
		);
	}

	refresh() {
		// always drop the previous doc's actions first — a doc with no
		// workflow_state (it predates the workflow) never reaches
		// show_actions, and would otherwise keep showing them
		this.frm.page.clear_actions_menu();

		// hide if its not yet saved
		if (this.frm.doc.__islocal) {
			this.set_default_state();
			return;
		}

		// state text
		const state = this.get_state();

		if (state) {
			// show actions from that state
			this.show_actions(state);
		}
	}

	show_actions() {
		var added = false;
		var me = this;

		// if the loaded doc is dirty, don't show workflow buttons
		if (this.frm.doc.__unsaved === 1) {
			return;
		}

		function has_approval_access(transition) {
			let approval_access = false;
			const user = frappe.session.user;
			if (
				user === "Administrator" ||
				transition.allow_self_approval ||
				user !== me.frm.doc.owner
			) {
				approval_access = true;
			}
			return approval_access;
		}

		// refresh() already cleared the menu synchronously; guard the async
		// re-fill against the user having navigated to another doc meanwhile
		const docname = this.frm.doc.name;
		frappe.workflow.get_transitions(this.frm.doc).then((transitions) => {
			if (this.frm.doc.name !== docname) return;
			transitions.forEach((d) => {
				if (frappe.user_roles.includes(d.allowed) && has_approval_access(d)) {
					added = true;
					me.frm.page.add_action_item(__(d.action), () =>
						me.handle_workflow_action(d, { confirm: true })
					);
				}
			});

			this.setup_btn(added);
		});
	}

	async handle_workflow_action(transition, { confirm = false } = {}) {
		if (this.workflow_action_in_progress) return;

		const { frm } = this;
		const docname = frm.doc.name;
		this.workflow_action_in_progress = true;
		let frozen = false;
		try {
			// A form may collect extra input (e.g. a reason) before the same native action.
			const extra = await frm.prepare_workflow_action?.(transition);
			if (extra === false || frm.doc.name !== docname) return;
			if (!extra?.confirmed && confirm && frappe.workflow.workflows[frm.doctype]?.enable_action_confirmation) {
				const confirmed = await new Promise((resolve) => {
					frappe.confirm(
						__("Are you sure you want to {0}?", [transition.action]),
						() => resolve(true),
						() => resolve(false)
					);
				});
				if (!confirmed || frm.doc.name !== docname) return;
			}

			// Before-action hooks can ask for confirmation and need an interactive screen.
			frm.selected_workflow_action = transition.action;
			await frm.script_manager.trigger("before_workflow_action");
			if (frm.doc.name !== docname) return;

			// Form scripts can provide a plain-text message for a particular transition.
			const message = frm.get_workflow_action_freeze_message?.(transition);
			frappe.dom.freeze(message ? frappe.utils.escape_html(message) : undefined);
			frozen = true;
			const doc = await frappe.xcall("frappe.model.workflow.apply_workflow", {
				...extra?.args,
				doc: frm.doc,
				action: transition.action,
			});
			frappe.model.sync(doc);
			if (frm.doc.name !== docname) return;
			frm.refresh();
			frm.selected_workflow_action = null;
			frm.script_manager.trigger("after_workflow_action");
		} catch (error) {
			// A dismissed confirmation rejects without an error.
			if (error != null) throw error;
		} finally {
			frm.selected_workflow_action = null;
			this.workflow_action_in_progress = false;
			if (frozen) frappe.dom.unfreeze();
		}
	}

	setup_btn(action_added) {
		if (action_added) {
			this.frm.page.btn_primary.addClass("hide");
			this.frm.page.btn_secondary.addClass("hide");
			this.frm.toolbar.current_status = "";
			this.setup_help();
		}
	}

	set_default_state() {
		var default_state = frappe.workflow.get_default_state(
			this.frm.doctype,
			this.frm.doc.docstatus
		);
		if (default_state) {
			this.frm.set_value(this.state_fieldname, default_state);
		}
	}

	get_state() {
		if (!this.frm.doc[this.state_fieldname]) {
			this.set_default_state();
		}
		return this.frm.doc[this.state_fieldname];
	}
};
