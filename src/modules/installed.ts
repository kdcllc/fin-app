/** Modules compiled into the app. */
import { billsModule } from "./bills";
import { businessModule } from "./business";
import { dataBrokersModule } from "./data-brokers";
import { investmentsModule } from "./investments";
import { receiptsModule } from "./receipts";
import type { AppModule } from "./types";

export const INSTALLED_MODULES: readonly AppModule[] = [
  businessModule,
  billsModule,
  receiptsModule,
  investmentsModule,
  dataBrokersModule,
];
