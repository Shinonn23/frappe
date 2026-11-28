import unittest
from unittest.mock import patch

import frappe
from frappe.utils.user import UserPermissions


class TestBootPermissions(unittest.TestCase):
	def test_administrator_gets_delete_for_regular_documents_without_a_role_grant(self):
		doctypes = {"Item Price": {}, "Child": {"istable": 1}, "Settings": {"issingle": 1}}
		for user, deletable in (("Administrator", ["Item Price"]), ("editor@example.test", [])):
			with (
				self.subTest(user=user),
				patch.object(UserPermissions, "setup_user"),
				patch.object(UserPermissions, "get_roles", return_value=[]),
				patch.object(UserPermissions, "build_doctype_map", lambda self: setattr(self, "doctype_map", doctypes)),
				patch.object(UserPermissions, "build_perm_map", lambda self: setattr(self, "perm_map", {})),
				patch.object(frappe.share, "get_shared_doctypes", return_value=[]),
				patch("frappe.utils.user.get_active_modules", return_value=[]),
				patch.object(frappe, "get_all", return_value=[]),
			):
				permissions = UserPermissions(user)
				permissions.build_permissions()
				self.assertEqual(permissions.can_delete, deletable)
