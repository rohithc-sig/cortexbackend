/// <reference path="./typings.d.ts" />

"use strict";

import powerbi from "powerbi-visuals-api";
import VisualConstructorOptions =
    powerbi.extensibility.visual.VisualConstructorOptions;
import VisualUpdateOptions =
    powerbi.extensibility.visual.VisualUpdateOptions;
import IVisual =
    powerbi.extensibility.visual.IVisual;
import IVisualHost =
    powerbi.extensibility.visual.IVisualHost;

import { App } from "./App";

import DataViewValueColumns =
    powerbi.DataViewValueColumns;

export interface RlsFilter {
    column: string;
    values: string[];
}

// A Power BI measure can only return one scalar, so the "RLS Filter"
// measure packs every column and value the viewer may see into one
// text value, in either format:
//   - COLUMN=value pairs:  REGION=East|REGION=West|DEPARTMENT=Sales
//     DAX (from a user-access mapping table):
//       CONCATENATEX(
//           FILTER(UserAccess, UserAccess[Email] = USERPRINCIPALNAME()),
//           UserAccess[RlsColumn] & "=" & UserAccess[RlsValue], "|")
//   - a JSON object:       {"REGION":["East","West"],"DEPARTMENT":"Sales"}
//
// Values of one column are alternatives (IN); different columns all
// apply together (AND). The value is everything after the first "=",
// so a value may itself contain "=".
export const RLS_VALUE_DELIMITER = "|";

const RLS_PAIR_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

function measureColumnValues(
    values: DataViewValueColumns | undefined,
    role: string
): any[] {
    const column = values?.find(
        valueColumn => valueColumn.source.roles?.[role]
    );

    return column?.values ? Array.from(column.values) : [];
}

// Non-blank measure results across all rows ("Context Fields" makes
// the measure evaluate once per row).
function measureTexts(
    values: DataViewValueColumns | undefined,
    role: string
): string[] {
    return measureColumnValues(values, role)
        .filter(value => value !== null && value !== undefined)
        .map(value => String(value).trim())
        .filter(text => text.length > 0);
}

function firstMeasureValue(
    values: DataViewValueColumns | undefined,
    role: string
): string | undefined {
    return measureTexts(values, role)[0];
}

function tryParseJson(text: string): any {
    if (!text.startsWith("[") && !text.startsWith("{")) {
        return undefined;
    }

    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function toStringList(value: any): string[] {
    const list = Array.isArray(value) ? value : [value];

    return list
        .filter(item => item !== null && item !== undefined)
        .map(item => String(item).trim())
        .filter(item => item.length > 0);
}

export function buildRlsFilters(
    values: DataViewValueColumns | undefined
): RlsFilter[] | undefined {
    // Grouped by upper-case column so "Region" and "REGION" merge.
    const grouped = new Map<string, { column: string; values: Set<string> }>();

    const add = (column: string, value: string) => {
        const cleanedColumn = column.trim();
        const cleanedValue = value.trim();

        if (!cleanedColumn || !cleanedValue) {
            return;
        }

        const key = cleanedColumn.toUpperCase();
        let entry = grouped.get(key);

        if (!entry) {
            entry = { column: cleanedColumn, values: new Set<string>() };
            grouped.set(key, entry);
        }

        entry.values.add(cleanedValue);
    };

    const unmatched: string[] = [];

    for (const text of measureTexts(values, "rlsValue")) {
        const parsed = tryParseJson(text);

        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [column, columnValues] of Object.entries(parsed)) {
                toStringList(columnValues).forEach(v => add(column, v));
            }

            continue;
        }

        for (const item of toStringList(text.split(RLS_VALUE_DELIMITER))) {
            const pair = RLS_PAIR_RE.exec(item);

            if (pair) {
                add(pair[1], pair[2]);
            } else {
                unmatched.push(item);
            }
        }
    }

    if (unmatched.length > 0) {
        console.warn(
            "Cortex visual: RLS items without a column were ignored. " +
            "Return COLUMN=value pairs or a JSON object from the RLS Filter measure.",
            unmatched
        );
    }

    // Sorted so the chat context key doesn't change when only the
    // order of the measure output does.
    const filters = Array.from(grouped.values())
        .map(entry => ({
            column: entry.column,
            values: Array.from(entry.values).sort()
        }))
        .filter(filter => filter.values.length > 0)
        .sort((x, y) => x.column.localeCompare(y.column));

    return filters.length > 0 ? filters : undefined;
}

export class Visual implements IVisual {
    private targetElement: HTMLElement;
    private app: App;

    constructor(options: VisualConstructorOptions) {
        this.targetElement = options.element;

        // Initialize the UI handler inside the visual container
        this.app = new App(this.targetElement, options.host);
    }

    public update(options: VisualUpdateOptions) {
        const dataView =
            options.dataViews &&
            options.dataViews[0];

        const contextPayload: {
            categories: Array<{
                columnName: string;
                values: any[];
            }>;
        } = {
            categories: []
        };

        // 1. Extract evaluated identity measures and slicer states.
        // Measures are evaluated once per row of "Context Fields",
        // so read every row instead of only the first one.
        const values = dataView?.categorical?.values;

        this.app.setUserEmail(
            firstMeasureValue(values, "userEmail")
        );

        this.app.setRlsFilters(
            buildRlsFilters(values)
        );

        if (
            dataView &&
            dataView.categorical &&
            dataView.categorical.categories
        ) {
            const categories =
                dataView.categorical.categories;

            contextPayload.categories =
                categories.map(cat => {
                    const colName =
                        cat.source.displayName ||
                        "Unknown Column";

                    // Get distinct active values passed by Power BI filters/slicers
                    const distinctValues =
                        Array.from(
                            new Set(cat.values)
                        );

                    return {
                        columnName: colName,
                        values: distinctValues
                    };
                });
        }

        // 2. Pass updated context to App UI
        this.app.setContext(contextPayload);

        // 3. Clear or restore the chat depending on whether the context changed
        this.app.onDataUpdated();
    }
}