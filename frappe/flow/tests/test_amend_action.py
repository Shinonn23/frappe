# Copyright (c) 2026, Frappe Technologies and contributors
# License: MIT. See LICENSE

from unittest import TestCase
from unittest.mock import Mock, patch

import frappe
from frappe.flow.tools import builtins
from frappe.model.docstatus import DocStatus


class TestFlowAmend(TestCase):
	def setUp(self):
		self.meta = Mock(is_submittable=True, allow_rename=False)
		self.meta.has_field.side_effect = {"amended_from", "cancel_reason", "amendment_date"}.__contains__
		self.meta.get_workflow.return_value = "Purchasing"
		self.meta.get_field.return_value = frappe._dict(options="Draft\nSubmitted\nCancelled")
		self.source = frappe._dict(
			doctype="Purchase Invoice",
			name="INV-1",
			docstatus=DocStatus.CANCELLED,
			status="Cancelled",
			approval_stage="Purchase Invoice Cancelled",
			bill_date="2026-11-30",
			cancel_reason="Correct supplier terms",
			meta=self.meta,
			has_permission=Mock(return_value=True),
			check_permission=Mock(),
		)
		self.draft = frappe._dict(self.source)
		self.draft.name = "INV-1-1"
		self.draft.set = self.draft.__setitem__
		self.draft.set_docstatus = Mock()
		self.draft.insert = Mock()
		self.workflow = frappe._dict(
			workflow_state_field="approval_stage",
			states=[frappe._dict(state="Purchase Invoice Draft", doc_status="0")],
		)
		self.enterContext(patch.object(builtins, "_", lambda text: text))

		def reject(message):
			raise frappe.ValidationError(message)

		self.enterContext(patch.object(frappe, "throw", side_effect=reject))
		self.db = self.enterContext(patch.object(frappe, "db", Mock()))
		self.db.get_value.return_value = None
		self.db.exists.return_value = None
		self.get_doc = self.enterContext(patch.object(frappe, "get_doc", return_value=self.source))
		self.copy = self.enterContext(patch.object(frappe, "copy_doc", return_value=self.draft))
		self.get_workflow = self.enterContext(
			patch.object(frappe, "get_cached_doc", return_value=self.workflow)
		)
		self.enterContext(patch.object(frappe.utils, "today", return_value="2026-12-15"))

	def amend(self):
		return builtins._apply_action(self.source.doctype, self.source.name, "amend", {"docstatus": 1})

	def test_amend_uses_configured_workflow_field_and_inserts_a_draft_only(self):
		self.assertEqual(self.amend(), {"name": "INV-1-1"})
		self.get_doc.assert_called_once_with(
			"Purchase Invoice", "INV-1", check_permission=True, for_update=True
		)
		self.source.check_permission.assert_called_once_with("amend")
		self.db.get_value.assert_called_once_with(
			"Purchase Invoice", {"amended_from": "INV-1"}, for_update=True
		)
		self.get_workflow.assert_called_once_with("Workflow", "Purchasing")
		self.assertTrue(self.draft.docstatus.is_draft())
		self.draft.set_docstatus.assert_called_once_with()
		self.assertEqual(self.draft.approval_stage, "Purchase Invoice Draft")
		self.assertEqual(self.draft.status, "Draft")
		self.assertIsNone(self.draft.cancel_reason)
		self.assertEqual(self.draft.amended_from, self.source.name)
		self.assertEqual(self.draft.amendment_date, "2026-12-15")
		self.assertEqual(self.draft.bill_date, self.source.bill_date)
		self.draft.insert.assert_called_once_with()
		self.assertTrue(self.source.docstatus.is_cancelled())
		self.assertEqual(self.source.approval_stage, "Purchase Invoice Cancelled")

	def test_document_without_workflow_preserves_other_status_options(self):
		self.meta.get_workflow.return_value = None
		self.meta.get_field.return_value = frappe._dict(options="Planned\nCancelled")
		self.draft.status = "Planned"
		self.amend()
		self.get_workflow.assert_not_called()
		self.assertEqual(self.draft.status, "Planned")
		self.assertTrue(self.draft.docstatus.is_draft())

	def test_duplicate_amendment_is_not_offered_or_created(self):
		self.db.exists.return_value = "INV-1-1"
		self.db.get_value.return_value = "INV-1-1"
		with self.assertRaisesRegex(frappe.ValidationError, "already been amended"):
			self.amend()
		self.copy.assert_not_called()
		with (
			patch.object(frappe, "has_permission", return_value=True),
			patch.object(builtins, "_workflow_actions", return_value=set()),
			patch.object(builtins, "_whitelisted_methods", return_value=[]),
		):
			self.assertNotIn("amend", builtins._doc_actions(self.source, self.meta)["lifecycle"])
			self.db.exists.return_value = None
			self.assertIn("amend", builtins._doc_actions(self.source, self.meta)["lifecycle"])
			self.source.has_permission.return_value = False
			self.assertNotIn("amend", builtins._doc_actions(self.source, self.meta)["lifecycle"])

	def test_missing_amend_permission_stops_before_copy(self):
		self.source.check_permission.side_effect = frappe.PermissionError
		with self.assertRaises(frappe.PermissionError):
			self.amend()
		self.copy.assert_not_called()

	def test_insert_still_checks_create_permission(self):
		self.draft.insert.side_effect = frappe.PermissionError
		with self.assertRaises(frappe.PermissionError):
			self.amend()
		self.draft.insert.assert_called_once_with()

	def test_non_cancelled_and_non_amendable_sources_are_rejected(self):
		for status in (0, 1):
			self.source.docstatus = status
			with self.assertRaises(frappe.ValidationError):
				self.amend()
		self.source.docstatus = 2
		self.meta.is_submittable = False
		with self.assertRaises(frappe.ValidationError):
			self.amend()
		self.copy.assert_not_called()

	def test_invalid_workflow_cannot_start_in_submitted_state(self):
		self.workflow.states[0].doc_status = "1"
		with self.assertRaisesRegex(frappe.ValidationError, "draft state"):
			self.amend()
		self.draft.insert.assert_not_called()
