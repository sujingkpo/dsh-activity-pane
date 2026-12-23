/**
 * 调用 DSH 原生会话导航：经 uiWorkspace.openSession 选中并显示目标会话。
 * 仅主会话（侧栏「活动会话」弹窗与内嵌「正在执行」列表）使用；服务缺失或调用抛错返回 false。
 */
export function openSession(uiWorkspace, target) {
	if (typeof uiWorkspace?.openSession !== "function") return false;
	try {
		uiWorkspace.openSession(target);
		return true;
	} catch {
		return false;
	}
}
