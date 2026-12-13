import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { CloudSyncSection } from "@/components/settings/cloud-sync-section";

afterEach(() => vi.unstubAllGlobals());

test("an Admin connects from the Cloud sync settings through sign-in, verification and confirmation", async () => {
  const disconnected = { state: "NOT_CONNECTED", connected: false, shopName: null, computerName: null };
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    if (path.endsWith("/status")) return Response.json(disconnected);
    if (path.endsWith("/owner-start")) {
      expect(JSON.parse(String(init.body))).toEqual({ email: "owner@example.test", ownerPassword: "owner-secret", password: "admin-secret" });
      return Response.json({ setupId: "setup-key" });
    }
    if (path.endsWith("/owner-verify")) {
      expect(JSON.parse(String(init.body))).toEqual({ setupId: "setup-key", code: "123456" });
      return Response.json({ shopName: "Fixture Shop" });
    }
    expect(path).toBe("/api/admin/cloud/owner-connect");
    expect(JSON.parse(String(init.body))).toEqual({ setupId: "setup-key", label: "Front" });
    return Response.json({ state: "BUILDING", connected: true, shopName: "Fixture Shop", computerName: "Front" });
  });
  vi.stubGlobal("fetch", fetcher);
  render(<CloudSyncSection />);
  fireEvent.click(await screen.findByText("Set up cloud sync in Shop POS"));
  fireEvent.change(screen.getByLabelText("Cloud owner email"), { target: { value: "owner@example.test" } });
  fireEvent.change(screen.getByLabelText("Cloud owner password"), { target: { value: "owner-secret" } });
  fireEvent.change(screen.getByLabelText("Shop POS Admin password"), { target: { value: "admin-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in to cloud" }));
  fireEvent.change(await screen.findByLabelText("Six-digit authenticator code"), { target: { value: "123456" } });
  fireEvent.click(screen.getByRole("button", { name: "Verify code" }));
  fireEvent.change(await screen.findByLabelText("Computer name (optional)"), { target: { value: "Front" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect this computer" }));
  await waitFor(() => expect(screen.getByText("Connected. Sending the first full copy")).toBeVisible());
  expect(screen.queryByText("Set up cloud sync in Shop POS")).not.toBeInTheDocument();
  expect(fetcher.mock.calls.some(([path]) => path.endsWith("/connect"))).toBe(false);
});
