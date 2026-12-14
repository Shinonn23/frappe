"""Offline tests for form layouts and the standard permission manager."""

import unittest
from unittest.mock import MagicMock, patch

import frappe
from frappe.core.page.permission_manager import permission_manager
from frappe.model.meta import Meta


class TestCustomLayoutOrder(unittest.TestCase):
	def test_custom_section_and_column_stay_in_their_target_tab(self):
		for fieldtype in ("Section Break", "Column Break"):
			with self.subTest(fieldtype=fieldtype):
				fields = [
					frappe._dict(fieldname="roles_tab", fieldtype="Tab Break"),
					frappe._dict(fieldname="roles_html", fieldtype="HTML"),
					frappe._dict(fieldname="workflow_tab", fieldtype="Tab Break"),
					frappe._dict(fieldname="workflow_html", fieldtype="HTML"),
					frappe._dict(
						fieldname="custom_layout",
						fieldtype=fieldtype,
						is_custom_field=True,
						insert_after="roles_html",
					),
				]
				meta = MagicMock(fields=fields, _fields={field.fieldname: field for field in fields})
				meta.field_order = []
				Meta.sort_fields(meta)
				meta._update_fields_based_on_order.assert_called_once_with(
					["roles_tab", "roles_html", "custom_layout", "workflow_tab", "workflow_html"]
				)


class TestPermissionActivityLog(unittest.TestCase):
	def test_requires_system_manager_before_reading_the_log(self):
		with (
			patch.object(frappe, "only_for", side_effect=frappe.PermissionError) as check,
			patch.object(frappe, "get_all") as read,
			self.assertRaises(frappe.PermissionError),
		):
			permission_manager.get_permission_logs("Role Profile")
		check.assert_called_once_with("System Manager")
		read.assert_not_called()

	def test_filters_the_log_and_reads_json_or_legacy_text(self):
		rows = [
			frappe._dict(creation="today", changes='{"to":{"read":1}}'),
			frappe._dict(creation="yesterday", changes="legacy"),
		]
		with (
			patch.object(frappe, "only_for"),
			patch.object(frappe, "get_all", return_value=rows) as read,
		):
			logs = permission_manager.get_permission_logs("Role Profile", limit=2)
		self.assertEqual(read.call_args.args, ("Permission Log",))
		self.assertEqual(
			read.call_args.kwargs["filters"], {"for_doctype": "DocType", "for_document": "Role Profile"}
		)
		self.assertEqual(read.call_args.kwargs["limit"], 2)
		self.assertEqual(logs[0].changed_at, "today")
		self.assertEqual(logs[0].changes, {"to": {"read": 1}})
		self.assertEqual(logs[1].changes, "legacy")
