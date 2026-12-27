import type { Partner } from "@tenonade/protocol";
import { fail } from "./errors.js";

export const sameName = (partner: Partner, name: string) => partner.name.toLowerCase() === name.trim().toLowerCase();

export function findPartner(partners: Partner[], name: string) {
  return partners.find(partner => sameName(partner, name)) ??
    fail("NotFound", "Unknown partner: " + name + (partners.length ? ". Available: " + partners.map(p => p.name).join(", ") : ""));
}
