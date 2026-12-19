/** Modules compiled into the app. */
import { billsModule } from "./bills";
import { businessModule } from "./business";
import type { AppModule } from "./types";

export const INSTALLED_MODULES: readonly AppModule[] = [businessModule, billsModule];
