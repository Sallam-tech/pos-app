"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useInventoryMutation, type AdminProduct, type MutationResult } from "@/lib/inventory/client";

export function ProductArchiveDialog({ product, onClose, onSaved }: {
  product: AdminProduct;
  onClose: () => void;
  onSaved: (result: MutationResult) => void;
}) {
  const id = useId();
  const [reason, setReason] = useState("");
  const mutation = useInventoryMutation(onSaved);

  return <Dialog open onOpenChange={open => { if (!open && !mutation.busy) onClose(); }}
    title="Delete Item from Products?"
    description={`${product.name} will move to Archived and stop appearing in checkout. Its stock and history will be kept.`}>
    <form className="grid gap-4" onSubmit={event => {
      event.preventDefault();
      if (!reason.trim() || mutation.uncertain || mutation.busy) return;
      void mutation.submit(`/api/admin/products/${product.id}/archive`, {
        productId: product.id,
        expectedProductVersion: product.productVersion,
        reason: reason.trim(),
      });
    }}>
      <Field id={id} label="Reason for Removal">
        <Input id={id} value={reason} onChange={event => setReason(event.target.value)} required
          disabled={mutation.busy || mutation.uncertain} maxLength={160} autoComplete="off" />
      </Field>
      {mutation.error && <p role="alert" className="text-sm text-danger">{mutation.error}</p>}
      <div className="flex flex-wrap justify-end gap-3">
        <Button variant="outline" disabled={mutation.busy} onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="destructive" loading={mutation.busy}
          disabled={mutation.uncertain || !reason.trim()}>Archive Item</Button>
      </div>
    </form>
  </Dialog>;
}
