import { mountVueIsland } from "@framework/ui/island";

import Page from "./notifications.vue";

export const mount = (el, context) => {
	const provider = window.frappe.ui.notification_provider?.();
	if (provider) return provider.mount_page(el, context.props);
	return mountVueIsland(el, { ...context, component: Page });
};
