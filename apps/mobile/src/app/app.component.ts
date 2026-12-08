import { Component, inject } from '@angular/core';
import { IonApp, IonRouterOutlet } from '@ionic/angular';
import { addIcons } from 'ionicons';
import {
  homeOutline, calendarOutline, clipboardOutline, mailOutline, personOutline, bookOutline,
  qrCodeOutline, scanOutline, add, checkmarkCircleOutline, cloudOfflineOutline, syncOutline,
  attachOutline, logOutOutline, timeOutline, shieldCheckmarkOutline, chevronForward,
  cameraOutline, closeOutline, notificationsOutline, eyeOutline, eyeOffOutline,
  chatbubblesOutline, refreshOutline, arrowBackOutline, moonOutline, sunnyOutline
} from 'ionicons/icons';
import { ThemeService } from './core/theme.service';

@Component({
  selector: 'app-root',
  templateUrl: 'app.component.html',
  standalone: true,
  imports: [IonApp, IonRouterOutlet],
})
export class AppComponent {
  readonly theme = inject(ThemeService);

  constructor() {
    addIcons({
      homeOutline, calendarOutline, clipboardOutline, mailOutline, personOutline, bookOutline,
      qrCodeOutline, scanOutline, add, checkmarkCircleOutline, cloudOfflineOutline, syncOutline,
      attachOutline, logOutOutline, timeOutline, shieldCheckmarkOutline, chevronForward,
      cameraOutline, closeOutline, notificationsOutline, eyeOutline, eyeOffOutline,
      chatbubblesOutline, refreshOutline, arrowBackOutline, moonOutline, sunnyOutline
    });
  }
}
