// Shows Money Book's phone alerts (like "You've spent $312 this month"). iPhones need every push shown right away.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { data = { body: event.data?.text() }; }
  event.waitUntil(self.registration.showNotification(data.title ?? "Money Book", {
    body: data.body ?? "", icon: "icon-pink-180.png", badge: "icon-pink-180.png", tag: "spending",
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (open.length) return open[0].focus();
    return self.clients.openWindow("./");
  })());
});
