import { expect, test } from "@playwright/test";
import { login, signup, isolateSpec } from "./helpers";

isolateSpec(); // V1 C7: fresh synthetic demo data before this spec, in each project

test("sign up, log out, log back in", async ({ page }) => {
  const phone = await signup(page, "سارة الاختبار");
  await expect(page.getByText("سارة الاختبار").filter({ visible: true }).first()).toBeVisible();
  const out = page.getByRole("button", { name: "خروج" }).filter({ visible: true });
  if (!(await out.count())) await page.getByRole("button", { name: /القائمة|المزيد|حسابي/ }).filter({ visible: true }).first().click();
  await page.getByRole("button", { name: "خروج" }).filter({ visible: true }).first().click();
  await page.waitForURL((u) => !u.pathname.startsWith("/app"));
  await page.goto("/app");
  await expect(page).toHaveURL(/\/login/);
  await login(page, phone);
  await expect(page).toHaveURL(/\/app/);
});

test("wrong OTP is rejected", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("رقم الجوال").fill("0599999999");
  await page.getByRole("button", { name: "أرسل رمز الدخول" }).click();
  await page.getByLabel("رمز التحقق").fill("000000");
  await page.getByRole("button", { name: "تحقّق" }).click();
  await expect(page.getByText("الرمز غير صحيح")).toBeVisible();
});
