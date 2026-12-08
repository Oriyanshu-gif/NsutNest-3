import { NextRequest } from 'next/server';
import { refreshImsAttendance } from '../../../../lib/ims-attendance-flow';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Refreshing drives the portal's login, form and table pages; let it finish. */
export const maxDuration = 60;
export async function POST(request: NextRequest) { return refreshImsAttendance(request); }
