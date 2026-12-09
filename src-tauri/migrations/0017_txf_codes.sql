-- TXF codes for the 30 seeded tax lines (task 07). Stored as the digits after 'N'.
-- Source: GnuCash tag 5.9, https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm
-- (code table; export format in gnucash/report/reports/locale-specific/us/taxtxf.scm).
-- Only UPDATEs; no invented codes. NULL where GnuCash has no matching code.

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N484 Sched A "Doctors, dentists, hospitals" (1990 line 1; no 'Medical and dental expenses' total code exists)
UPDATE tax_lines SET txf_code = '484' WHERE code = 'SCH_A_MEDICAL';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N275 Sched A "State income taxes" (2018 line 5a (N544 Local income taxes also maps to 5a))
UPDATE tax_lines SET txf_code = '275' WHERE code = 'SCH_A_STATE_LOCAL_TAX';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N276 Sched A "Real estate taxes" (2018 line 5b)
UPDATE tax_lines SET txf_code = '276' WHERE code = 'SCH_A_REAL_ESTATE_TAX';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N535 Sched A "Personal property taxes" (2018 line 5c)
UPDATE tax_lines SET txf_code = '535' WHERE code = 'SCH_A_PERSONAL_PROPERTY_TAX';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N283 Sched A "Home mortgage interest (1098)" (2018 line 8a)
UPDATE tax_lines SET txf_code = '283' WHERE code = 'SCH_A_MORTGAGE_INTEREST';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N280 Sched A "Cash charity contributions" (2018 line 11)
UPDATE tax_lines SET txf_code = '280' WHERE code = 'SCH_A_CHARITY_CASH';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N485 Sched A "Non-cash charity contributions" (2018 line 12)
UPDATE tax_lines SET txf_code = '485' WHERE code = 'SCH_A_CHARITY_NONCASH';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N293 Sched C "Gross receipts or sales" (2012 line 1)
UPDATE tax_lines SET txf_code = '293' WHERE code = 'SCH_C_GROSS_RECEIPTS';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N304 Sched C "Advertising" (1989 line 8)
UPDATE tax_lines SET txf_code = '304' WHERE code = 'SCH_C_ADVERTISING';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N306 Sched C "Car and truck expenses" (Sched C line 9)
UPDATE tax_lines SET txf_code = '306' WHERE code = 'SCH_C_CAR_TRUCK';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N307 Sched C "Commissions and fees" (Sched C line 10)
UPDATE tax_lines SET txf_code = '307' WHERE code = 'SCH_C_COMMISSIONS';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N685 Sched C "Contract labor" (Sched C line 11)
UPDATE tax_lines SET txf_code = '685' WHERE code = 'SCH_C_CONTRACT_LABOR';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N310 Sched C "Insurance, other than health" (1990 line 15)
UPDATE tax_lines SET txf_code = '310' WHERE code = 'SCH_C_INSURANCE';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N312 Sched C "Interest expense, other" (1990 line 16b)
UPDATE tax_lines SET txf_code = '312' WHERE code = 'SCH_C_INTEREST_OTHER';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N298 Sched C "Legal and professional fees" (1990 line 17)
UPDATE tax_lines SET txf_code = '298' WHERE code = 'SCH_C_LEGAL_PROFESSIONAL';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N313 Sched C "Office expenses" (1990 line 18)
UPDATE tax_lines SET txf_code = '313' WHERE code = 'SCH_C_OFFICE';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N300 Sched C "Rent/lease other bus. prop." (1990 line 20b)
UPDATE tax_lines SET txf_code = '300' WHERE code = 'SCH_C_RENT_OTHER';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N315 Sched C "Repairs and maintenance" (1990 line 21)
UPDATE tax_lines SET txf_code = '315' WHERE code = 'SCH_C_REPAIRS';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N301 Sched C "Supplies (not from Cost of Goods Sold)" (1990 line 22)
UPDATE tax_lines SET txf_code = '301' WHERE code = 'SCH_C_SUPPLIES';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N316 Sched C "Taxes and licenses" (1990 line 23)
UPDATE tax_lines SET txf_code = '316' WHERE code = 'SCH_C_TAXES_LICENSES';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N317 Sched C "Travel" (1990 line 24a)
UPDATE tax_lines SET txf_code = '317' WHERE code = 'SCH_C_TRAVEL';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N294 Sched C "Meals and entertainment" (1990 line 24b)
UPDATE tax_lines SET txf_code = '294' WHERE code = 'SCH_C_MEALS';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N318 Sched C "Utilities" (1990 line 25)
UPDATE tax_lines SET txf_code = '318' WHERE code = 'SCH_C_UTILITIES';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N302 Sched C "Other business expenses" (2011 line 27a)
UPDATE tax_lines SET txf_code = '302' WHERE code = 'SCH_C_OTHER';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N460 W-2 "Salary or wages, self" (1993 line 1)
UPDATE tax_lines SET txf_code = '460' WHERE code = 'W2_WAGES';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N287 Sched B "Interest income" (1990 line 1 (Sched B))
UPDATE tax_lines SET txf_code = '287' WHERE code = 'F1099_INT';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N286 Sched B "Total dividend income" (1990 line 5 (Sched B))
UPDATE tax_lines SET txf_code = '286' WHERE code = 'F1099_DIV';

-- https://github.com/Gnucash/gnucash/blob/5.9/libgnucash/tax/us/txf.scm N561 F1099-NEC "Nonemployee compensation" (2020 line 1)
UPDATE tax_lines SET txf_code = '561' WHERE code = 'F1099_NEC';

-- HSA_CONTRIB and HSA_DIST (Form 8889) stay NULL: GnuCash txf.scm 5.9 defines no Form 8889 / HSA TXF codes.
