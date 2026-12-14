import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function openProfile(roles, userRoles = ["System Manager"]) {
  const calls = [];
  let handlers;
  const frm = {
    doctype: "Role Profile",
    fields_dict: { roles_html: { wrapper: {} } },
    doc: {
      roles: roles.map((role) => ({ name: role, doctype: "Has Role", role })),
      approval_grants: [{ step: "approval" }],
    },
  };
  const frappe = {
    user_roles: userRoles,
    meta: { get_docfield: () => ({ options: "Has Role" }) },
    ui: {
      form: {
        on(doctype, events) {
          assert.equal(doctype, frm.doctype);
          handlers = events;
        },
        make_control: ({ df }) => ({
          df,
          get_checked_options() {
            return this.selected_options;
          },
          refresh_input() {},
        }),
      },
    },
    xcall(method) {
      calls.push(method);
      return Promise.resolve(["Sales User", "Approver", "Accounts User"]);
    },
    model: {
      clear_doc(doctype, name) {
        assert.equal(doctype, "Has Role");
        frm.doc.roles = frm.doc.roles.filter((r) => r.name !== name);
      },
      add_child(doc, doctype, fieldname) {
        const row = { doctype };
        doc[fieldname].push(row);
        return row;
      },
    },
  };
  const context = vm.createContext({
    frappe,
    __: (label) => label,
    $: () => ({ find: () => ({ attr() {} }) }),
    has_common: (a, b) => a.some((role) => b.includes(role)),
  });
  for (const path of [
    "../../public/js/frappe/roles_editor.js",
    "../../core/doctype/role_profile/role_profile.js",
  ]) {
    vm.runInContext(
      readFileSync(new URL(path, import.meta.url), "utf8"),
      context
    );
  }
  handlers.refresh(frm);
  return { frm, handlers, calls };
}

test("Role Profile uses one native role picker with all active roles", async () => {
  const { frm, calls } = openProfile(["Approver"]);
  const { df } = frm.roles_editor.multicheck;
  assert.equal(df.fieldtype, "MultiCheck");
  assert.equal(df.select_all, true);
  const choices = await df.get_data();
  assert.deepEqual(calls, ["frappe.core.doctype.user.user.get_all_roles"]);
  assert.deepEqual(
    choices.map((item) => [item.value, item.checked]),
    [
      ["Sales User", false],
      ["Approver", true],
      ["Accounts User", false],
    ]
  );
});

test("refresh and validation preserve selections before the list loads and when switching profiles", () => {
  const { frm, handlers } = openProfile(["Sales User", "Approver"]);
  const editor = frm.roles_editor;
  handlers.validate(frm);
  assert.deepEqual(
    frm.doc.roles.map((row) => row.role),
    ["Sales User", "Approver"]
  );
  frm.doc = { roles: [{ role: "Accounts User" }] };
  handlers.refresh(frm);
  assert.equal(frm.roles_editor, editor);
  assert.deepEqual(editor.multicheck.get_checked_options(), ["Accounts User"]);
});

test("changing the role list updates Has Role and leaves other child rows alone", () => {
  const { frm, handlers } = openProfile(["Sales User", "Approver"]);
  frm.roles_editor.multicheck.selected_options = ["Approver", "Accounts User"];
  handlers.validate(frm);
  assert.deepEqual(
    frm.doc.roles.map((row) => row.role),
    ["Approver", "Accounts User"]
  );
  assert.deepEqual(frm.doc.approval_grants, [{ step: "approval" }]);
});

test("a user without role administration privileges gets no role picker", () => {
  const { frm, handlers, calls } = openProfile(["Sales User"], ["Sales User"]);
  handlers.validate(frm);
  assert.equal(frm.roles_editor, undefined);
  assert.deepEqual(calls, []);
});
