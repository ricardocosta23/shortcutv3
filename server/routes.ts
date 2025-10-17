import type { Express } from "express";
import { createServer, type Server } from "http";
import bcrypt from "bcrypt";
import rateLimit from "express-rate-limit";
import { storage } from "./storage";
import { insertPropertySchema, insertUserSchema } from "@shared/schema";
import { z } from "zod";
import { properties } from "@shared/schema";
import { eq } from "drizzle-orm";
import { getLocationImage, locationImages } from "./location-images";
import fs from "fs/promises";

const AUTO_DELETE_DAYS = parseInt(process.env.AUTO_DELETE_DAYS || "30", 10);

const checkOwnerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  message: { error: "Too many requests, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
});

const whatsappLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: "Too many requests, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
});

const authMiddleware = async (req: any, res: any, next: any) => {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Authentication required" });
  }

  const user = await storage.getUser(req.session.userId);
  if (!user) {
    return res.status(401).json({ error: "Invalid session" });
  }

  req.user = user;
  next();
};

const adminMiddleware = (req: any, res: any, next: any) => {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
};

export async function registerRoutes(app: Express): Promise<Server> {
  setInterval(async () => {
    const deleted = await storage.deleteOldProperties(AUTO_DELETE_DAYS);
    if (deleted > 0) {
      console.log(`Auto-deleted ${deleted} old properties`);
    }
  }, 24 * 60 * 60 * 1000);

  app.post("/api/auth/login", async (req: any, res) => {
    try {
      const { username, password } = req.body;

      if (!username || !password) {
        return res.status(400).json({ error: "Username and password required" });
      }

      const user = await storage.getUserByUsername(username);
      if (!user) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      const validPassword = await bcrypt.compare(password, user.password);
      if (!validPassword) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      req.session.userId = user.id;

      await storage.createAccessLog({
        username: user.username,
        action: "login",
        propertyId: null,
      });

      res.json({
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
        },
      });
    } catch (error: any) {
      console.error("Login error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/auth/logout", (req: any, res) => {
    req.session.destroy((err: any) => {
      if (err) {
        return res.status(500).json({ error: "Logout failed" });
      }
      res.json({ success: true });
    });
  });

  app.get("/api/properties", async (req: any, res) => {
    try {
      let properties = await storage.getAllProperties();
      
      const userId = req.session?.userId;
      const user = userId ? await storage.getUser(userId) : null;
      const userRole = user?.role || "user_general";
      
      if (!user || userRole === "user_general") {
        properties = properties.filter((p) => p.hide === "show");
      }
      
      let rentedPropertyIds: string[] = [];
      if (userId) {
        rentedPropertyIds = await storage.getUserRentedProperties(userId);
      }
      
      const propertiesWithStatus = properties.map((p) => ({
        ...p,
        markedAsRented: rentedPropertyIds.includes(p.id),
      }));
      
      res.json(propertiesWithStatus);
    } catch (error: any) {
      console.error("Get properties error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/properties/:id", async (req, res) => {
    try {
      const property = await storage.getProperty(req.params.id);
      if (!property) {
        return res.status(404).json({ error: "Property not found" });
      }
      res.json(property);
    } catch (error: any) {
      console.error("Get property error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/properties/:id/check-owner",
    checkOwnerLimiter,
    async (req, res) => {
      try {
        const property = await storage.getProperty(req.params.id);
        if (!property) {
          return res.status(404).json({ error: "Property not found" });
        }

        await storage.updateProperty(req.params.id, {
          ownerRevealed: (property.ownerRevealed || 0) + 1,
        });

        await storage.createAccessLog({
          username: "guest",
          action: "check_owner",
          propertyId: req.params.id,
        });

        res.json({ success: true });
      } catch (error: any) {
        console.error("Check owner error:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.post(
    "/api/properties/:id/whatsapp",
    whatsappLimiter,
    async (req, res) => {
      try {
        const property = await storage.getProperty(req.params.id);
        if (!property) {
          return res.status(404).json({ error: "Property not found" });
        }

        await storage.updateProperty(req.params.id, {
          whatsappClicks: (property.whatsappClicks || 0) + 1,
        });

        await storage.createAccessLog({
          username: "guest",
          action: "whatsapp_click",
          propertyId: req.params.id,
        });

        res.json({ success: true });
      } catch (error: any) {
        console.error("WhatsApp click error:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.post("/api/properties/:id/mark-rented", authMiddleware, async (req: any, res) => {
    try {
      const property = await storage.getProperty(req.params.id);
      if (!property) {
        return res.status(404).json({ error: "Property not found" });
      }

      const { isRented } = req.body;
      await storage.setPropertyRentedStatus(req.user.id, req.params.id, isRented);

      res.json({ success: true });
    } catch (error: any) {
      console.error("Mark rented error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/properties/upload", async (req, res) => {
    try {
      const { properties } = req.body;

      if (!Array.isArray(properties)) {
        return res.status(400).json({ error: "Properties must be an array" });
      }

      const validatedProperties = properties.slice(0, 20);
      let successCount = 0;

      for (const prop of validatedProperties) {
        try {
          // Auto-assign location image from admin panel if not provided
          if (!prop.image) {
            const locationImage = getLocationImage(prop.city);
            if (locationImage) {
              prop.image = locationImage;
            }
          }

          const validated = insertPropertySchema.parse(prop);
          const propertyWithHide = {
            ...validated,
            hide: prop.hide?.toLowerCase() === "hide" ? "hide" : "show",
          };
          await storage.createProperty(propertyWithHide);
          successCount++;
        } catch (validationError) {
          console.error("Property validation error:", validationError);
        }
      }

      res.json({
        success: true,
        count: successCount,
        message: `${successCount} properties uploaded successfully`,
      });
    } catch (error: any) {
      console.error("Upload error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/admin/users", authMiddleware, adminMiddleware, async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      const sanitizedUsers = users.map((u) => ({
        id: u.id,
        username: u.username,
        role: u.role,
      }));
      res.json(sanitizedUsers);
    } catch (error: any) {
      console.error("Get users error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/admin/users", authMiddleware, adminMiddleware, async (req, res) => {
    try {
      const validated = insertUserSchema.parse(req.body);

      const existingUser = await storage.getUserByUsername(validated.username);
      if (existingUser) {
        return res.status(400).json({ error: "Username already exists" });
      }

      const hashedPassword = await bcrypt.hash(validated.password, 10);
      const user = await storage.createUser({
        ...validated,
        password: hashedPassword,
      });

      res.json({
        id: user.id,
        username: user.username,
        role: user.role,
      });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors[0].message });
      }
      console.error("Create user error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/admin/users/:id", authMiddleware, adminMiddleware, async (req, res) => {
    try {
      await storage.deleteUser(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete user error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Delete a property (admin only)
  app.delete("/api/properties/:id", async (req, res) => {
    try {
      await storage.deleteProperty(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get all location images
  app.get("/api/location-images", async (req, res) => {
    res.json(locationImages);
  });

  // Add or update a location image
  app.post("/api/location-images", async (req, res) => {
    try {
      const { city, url } = req.body;
      if (!city || !url) {
        return res.status(400).json({ error: "City and URL are required" });
      }

      locationImages[city] = url;

      // Update the file
      const fileContent = `
// Location images database - maps city names to image URLs
export const locationImages: Record<string, string> = ${JSON.stringify(locationImages, null, 2)};

// Helper function to get image for a location
export function getLocationImage(city: string): string | undefined {
  // Try exact match first
  if (locationImages[city]) {
    return locationImages[city];
  }

  // Try case-insensitive match
  const normalizedCity = city.trim();
  const match = Object.keys(locationImages).find(
    key => key.toLowerCase() === normalizedCity.toLowerCase()
  );

  return match ? locationImages[match] : undefined;
}
`;

      await fs.writeFile('./server/location-images.ts', fileContent, 'utf-8');
      res.json({ success: true, locationImages });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Delete a location image
  app.delete("/api/location-images/:city", async (req, res) => {
    try {
      const city = decodeURIComponent(req.params.city);
      delete locationImages[city];

      // Update the file
      const fileContent = `
// Location images database - maps city names to image URLs
export const locationImages: Record<string, string> = ${JSON.stringify(locationImages, null, 2)};

// Helper function to get image for a location
export function getLocationImage(city: string): string | undefined {
  // Try exact match first
  if (locationImages[city]) {
    return locationImages[city];
  }

  // Try case-insensitive match
  const normalizedCity = city.trim();
  const match = Object.keys(locationImages).find(
    key => key.toLowerCase() === normalizedCity.toLowerCase()
  );

  return match ? locationImages[match] : undefined;
}
`;

      await fs.writeFile('./server/location-images.ts', fileContent, 'utf-8');
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });


  app.delete("/api/admin/properties/:id", authMiddleware, adminMiddleware, async (req, res) => {
    try {
      await storage.deleteProperty(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete property error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/admin/logs", authMiddleware, adminMiddleware, async (req, res) => {
    try {
      const logs = await storage.getAllAccessLogs();
      res.json(logs);
    } catch (error: any) {
      console.error("Get logs error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  const httpServer = createServer(app);

  return httpServer;
}