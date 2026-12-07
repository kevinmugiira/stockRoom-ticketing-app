
/**
 * Identifies the business operation responsible for a physical stock posting.
 *
 * Holds and alterations are intentionally excluded: they affect availability,
 * but do not necessarily change physical stock on hand. Set breaking is also
 * an audit/handling event, not a change in the total number of pieces.
 */

export type MovementReferenceType =
    | 'PURCHASE_RECEIPT'
    | 'TRANSFER_DISPATCH'
    | 'TRANSFER_RECEIPT'
    | 'COUNT_APPROVAL'
    | 'MANUAL_ADJUSTMENT'
    | 'DAILY_SOLD_ENTRY'
    | 'OPENING_STOCK_IMPORT'
    | 'REVERSAL';

export interface MovementReference {
    readonly type: MovementReferenceType;
    readonly id: string;
}