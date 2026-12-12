import { Request, Response } from "express";
import { clientInfo } from "../../lib/clientInfo";
import { ok } from "../../utils/respond";
import { ClearNotificationsQuery, ListNotificationsQuery, NotificationIdParam, UpdatePreferencesInput } from "./notification.schema";
import {
  clearAllNotifications,
  deleteNotification,
  getNotification,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "./notification.service";
import { getPreferences, updatePreferences } from "./preferences.service";

export async function getNotifications(req: Request, res: Response): Promise<void> {
  const query = req.valid!.query as ListNotificationsQuery;
  const { data, total } = await listNotifications(req.supabase!, query, {
    includeAnnouncements: clientInfo(req).capabilities.has("announcements"),
    includeSupport: clientInfo(req).capabilities.has("support"),
  });
  ok(res, data, 200, { page: query.page, pageSize: query.pageSize, total });
}

export async function getNotificationDetail(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as NotificationIdParam;
  const notification = await getNotification(req.supabase!, id);
  ok(res, notification);
}

export async function postMarkRead(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as NotificationIdParam;
  const notification = await markNotificationRead(req.supabase!, id);
  ok(res, notification);
}

/**
 * Soft delete -- removes the notification from the caller's inbox while the row,
 * its delivery audit trail and its idempotency key all survive.
 *
 * Responds `200 {"data":{"id","deleted":true}}` rather than a bodyless 204,
 * matching every other delete in the codebase (deleteDevice,
 * deleteLocationHandler, the availability and media deletes). That is not
 * cosmetic: the iOS APIClient's `delete(endpoint:)` decodes an
 * `Envelope<EmptyResponse>` from the response body, so a 204 with no body fails
 * to decode client-side.
 */
export async function deleteNotificationHandler(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as NotificationIdParam;
  await deleteNotification(req.supabase!, id);
  ok(res, { id, deleted: true });
}

export async function deleteAllNotificationsHandler(req: Request, res: Response): Promise<void> {
  const query = req.valid!.query as ClearNotificationsQuery;
  const count = await clearAllNotifications(req.supabase!, req.user!.id, {
    before: query.before,
    includeAnnouncements: clientInfo(req).capabilities.has("announcements"),
    includeSupport: clientInfo(req).capabilities.has("support"),
  });
  ok(res, { cleared: count });
}

export async function postMarkAllRead(req: Request, res: Response): Promise<void> {
  const count = await markAllNotificationsRead(req.supabase!, req.user!.id);
  ok(res, { marked_read: count });
}

export async function getNotificationPreferences(req: Request, res: Response): Promise<void> {
  const preferences = await getPreferences(req.supabase!, req.user!.id);
  ok(res, preferences);
}

export async function patchNotificationPreferences(req: Request, res: Response): Promise<void> {
  const input = req.valid!.body as UpdatePreferencesInput;
  const preferences = await updatePreferences(req.supabase!, req.user!.id, input);
  ok(res, preferences);
}
