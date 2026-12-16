import unittest
from unittest.mock import patch

import frappe
from frappe.model import workflow


class TestCommonWorkflowActions(unittest.TestCase):
	def setUp(self):
		self.enterContext(patch.object(frappe, "session", frappe._dict(user="reviewer")))
		self.transitions = self.enterContext(patch.object(workflow, "get_transitions"))

	def actions(self, *docs):
		return workflow.get_common_transition_actions(list(docs), "Order")

	def test_single_selection_with_multiple_roles(self):
		self.transitions.return_value = [{"action": "Approve"}, {"action": "Approve"}, {"action": "Submit"}]
		self.assertEqual(self.actions({"owner": "maker"}), ["Approve", "Submit"])

	def test_only_common_actions_in_first_document_order(self):
		self.transitions.side_effect = [
			[{"action": "Review"}, {"action": "Submit"}, {"action": "Return"}],
			[{"action": "Return"}, {"action": "Review"}, {"action": "Review"}],
		]
		self.assertEqual(self.actions({}, {}), ["Review", "Return"])

	def test_unknown_state_cannot_inherit_another_documents_actions(self):
		self.transitions.side_effect = [[{"action": "Review"}], workflow.WorkflowStateError()]
		self.assertEqual(self.actions({}, {}), [])

	def test_last_matching_role_controls_self_approval(self):
		self.transitions.return_value = [
			{"action": "Approve", "allow_self_approval": 1},
			{"action": "Approve", "allow_self_approval": 0},
		]
		self.assertEqual(self.actions({"owner": "reviewer"}), [])


class TestWorkflowMenu(unittest.TestCase):
	def setUp(self):
		self.enterContext(patch.object(frappe, "session", frappe._dict(user="reviewer")))
		self.enterContext(
			patch.object(frappe, "get_hooks", return_value={"Review": {"Submit": ["Submit Closing"]}})
		)
		self.wf = frappe._dict(name="Review")
		self.doc = frappe._dict(owner="maker")
		self.normal = {"action": "Submit", "next_state": "Submitted"}
		self.closing = {"action": "Submit Closing", "next_state": "Submitted"}

	def menu(self, *rows):
		return workflow._menu_transitions(self.doc, self.wf, rows)

	def test_specific_action_only_when_available_and_equivalent(self):
		self.assertEqual(self.menu(self.normal), [self.normal])
		self.assertEqual(self.menu(self.closing), [self.closing])
		self.assertEqual(self.menu(self.normal, self.closing), [self.closing])
		other = dict(self.closing, next_state="Waiting for Approval")
		self.assertEqual(self.menu(self.normal, other), [self.normal, other])
		self.wf.name = "Other"
		self.assertEqual(self.menu(self.normal, self.closing), [self.normal, self.closing])

	def test_disallowed_specific_action_never_hides_a_permitted_command(self):
		self.doc.owner = "reviewer"
		allowed = dict(self.normal, allow_self_approval=1)
		first = dict(self.closing, allow_self_approval=1)
		self.assertEqual(self.menu(allowed, first, self.closing), [allowed])
		self.assertEqual(self.menu(allowed, self.closing, first), [self.closing, first])

	def test_different_intents_remain_available_even_when_the_destination_matches(self):
		recall = {"action": "Recall for Editing", "next_state": "Draft"}
		send_back = {"action": "Return for Changes", "next_state": "Draft"}
		self.assertEqual(self.menu(recall, send_back), [recall, send_back])
