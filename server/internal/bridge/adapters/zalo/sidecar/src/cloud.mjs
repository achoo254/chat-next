// The account's own storage conversation in Zalo ("My Documents", "Cloud của tôi"). Zalo names
// it in what it answers to the login (send2me_id); messages the owner keeps there are 1-1
// messages to that id. Reading it makes no request.

/**
 * @param {{ getContext: () => { loginInfo?: { send2me_id?: unknown } } }} api
 * @returns {string} the id of the conversation, "" when Zalo gave none that is usable
 */
export function cloudIdOf(api) {
	const id = api.getContext().loginInfo?.send2me_id;
	const text = typeof id === "number" || typeof id === "string" ? String(id) : "";
	return /^[1-9][0-9]{0,19}$/.test(text) ? text : "";
}
